/* Relay question pipeline ("adaptive multi-slot pipeline").
 *
 * The pipeline keeps a small array of slots:
 *   • slots[0]      — the question on screen being answered right now
 *   • slots[1..n-1] — questions being pre-generated behind the scenes
 *
 * Depth adapts between PIPELINE_DEPTH (2) and PIPELINE_DEPTH_ULTRA (4):
 *   • It starts at 2 (current + one pre-generated).
 *   • When the resident model has been generating quickly it expands: 3 slots
 *     under FAST_GENERATION_MS, 4 under ULTRA_GENERATION_MS, so a fast reader
 *     never hits a visible gap.
 *   • When generations slow down (average over SLOW_GENERATION_MS), fail,
 *     or Data Saver is on, it contracts back to 2 — a struggling device
 *     should not spend GPU time pre-generating questions the player will
 *     not reach in time.
 *
 * Q1 is generated immediately. While the user answers Q1, the single resident
 * model generates the queued slots from many cached sources. When Q1 is
 * answered, the next ready question is shown and empty slots refill. If no
 * slot is ready yet, the player briefly sees a loading state while it finishes.
 *
 * Every generated question passes through the same validation, prompt
 * persistence (recordPrompt) and fact memory (recordQuestionFact) as the
 * online path, so cross-path dedup stays airtight. When the model exhausts
 * its attempt budget, a zero-latency extractive fallback (lib/extractive)
 * fills the slot from already-fetched passages instead of leaving the player
 * waiting — verified by construction, never hallucinated.
 */
import type { Difficulty, Question } from "../types";
import {
  generateOneWithWebLLM,
  loadedWebLLMModels,
} from "./ai";
import { buildExtractiveFallback } from "./extractive";
import { noteTiming, nowMs, recentTimings, type StageTiming } from "./genTiming";
import type { InternetResearch } from "./internetResearch";
import { QUESTION_ASPECTS, factKeyForQuestion, type QuestionSteer } from "./quizGeneration";
import { loadAskedPrompts, loadSubjectFacts, recordPrompt, recordQuestionFact, clearQuestionMemory } from "./storage";
import { findSemanticDuplicate, findSemanticDuplicateNonBlocking } from "@/shared/embeddings";

/** Base number of pipeline slots: the question on screen + one pre-generated. */
export const PIPELINE_DEPTH = 2;
/** Maximum adaptive depth on comfortably fast devices: on screen + TWO pre-generated. */
export const PIPELINE_DEPTH_MAX = 3;
/** Adaptive depth on very fast devices: on screen + THREE pre-generated. */
export const PIPELINE_DEPTH_ULTRA = 4;

/** Average slot-generation time (ms) below which the pipeline expands to
 *  PIPELINE_DEPTH_MAX — generation is outrunning the answer cycle, so an
 *  extra buffered question removes any chance of a visible gap. */
const FAST_GENERATION_MS = 6_000;
/** Average slot-generation time (ms) below which the pipeline expands to
 *  PIPELINE_DEPTH_ULTRA — the model is more than twice as fast as the answer
 *  cycle, so a fourth slot stays full without stealing GPU time. */
const ULTRA_GENERATION_MS = 2_500;
/** Average slot-generation time (ms) above which the pipeline contracts back
 *  to PIPELINE_DEPTH — the device cannot keep a deep buffer filled, and
 *  pre-generating more would spend GPU time the current question needs. */
const SLOW_GENERATION_MS = 20_000;
/** How many recent successful generations feed the depth average. */
const DEPTH_WINDOW = 3;

/** Quiet generation attempts per background slot before the extractive floor. */
const SLOT_ATTEMPTS = 2;
/** Model label for slots filled by the verified extractive fallback. */
const EXTRACTIVE_LABEL = "extractive (verified)";

export interface RelayParams {
  subject: string;
  difficulty: Difficulty;
  excludePrompts: string[];
  facetIndex: number;
  primaryModel: string;
  research: InternetResearch | null;
}

/** One pipeline slot: the question being answered or the one being pre-generated. */
export interface RelaySlot {
  question: Question | null;
  model: string;
  status: "empty" | "generating" | "ready";
  error: string | null;
}

/** Adaptive slot array. slots[0] is the question being answered; slots[1..]
 *  are pre-generated behind the scenes. Length follows targetDepth (2–3). */
let slots: RelaySlot[] = [];
let targetDepth = PIPELINE_DEPTH;

let pipelineSubject = "";
let pipelineDifficulty: Difficulty | null = null;
let pipelinePrimaryModel = ""; // user-selected model for pipeline generation
let cachedResearch: InternetResearch | null = null;
let excludePrompts: string[] = [];
let facetIndex = 0;
let modelTurn = 0; // used for steering rotation

let generationInFlight = false;
/** Bumped on every reset. In-flight generations from an older epoch drop
 *  their results instead of writing stale-subject questions into a fresh
 *  pipeline (a reset mid-generation must never recycle old content). */
let pipelineEpoch = 0;
/** Durations (ms) of recent PURE-MODEL slot generations — the depth signal.
 *  Slots saved by the extractive floor are excluded: they mean the model was
 *  slow or failing, not fast. */
let recentGenerationMs: number[] = [];
/** Consecutive slot failures (model attempts AND extractive floor exhausted). */
let consecutiveFailures = 0;
/** Duration of the most recent pure-model generation (ms) — feeds the depth signal. */
let lastModelDurationMs: number | null = null;

function emptySlot(): RelaySlot {
  return { question: null, model: "", status: "empty", error: null };
}

/** Resize the slot array to targetDepth. Growth appends empty slots;
 *  shrinking only drops TRAILING EMPTY slots — a ready question the player
 *  has not seen yet, or a slot holding an error for the UI, is never
 *  discarded. */
function syncSlotCount(): void {
  while (slots.length < targetDepth) slots.push(emptySlot());
  while (slots.length > targetDepth) {
    const last = slots[slots.length - 1];
    if (last.status === "empty" && !last.question && !last.error) slots.pop();
    else break;
  }
}

function dataSaverOn(): boolean {
  try {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    return connection?.saveData === true;
  } catch {
    return false;
  }
}

/** Recompute the adaptive depth from recent generation speed and system
 *  state, then resize the slot array to match. */
function updateAdaptiveDepth(): void {
  const previous = targetDepth;
  if (dataSaverOn() || consecutiveFailures > 0) {
    // Data Saver or a failing device must never expand; a failure streak
    // also contracts — queueing more pre-generation while the model
    // struggles only spends GPU time on questions the player won't reach.
    targetDepth = PIPELINE_DEPTH;
  } else if (recentGenerationMs.length > 0) {
    const window = recentGenerationMs.slice(-DEPTH_WINDOW);
    const avg = window.reduce((sum, ms) => sum + ms, 0) / window.length;
    if (avg < ULTRA_GENERATION_MS) targetDepth = PIPELINE_DEPTH_ULTRA;
    else if (avg < FAST_GENERATION_MS) targetDepth = PIPELINE_DEPTH_MAX;
    else if (avg > SLOW_GENERATION_MS) targetDepth = PIPELINE_DEPTH;
    // Hysteresis: between the fast and slow thresholds keep the current
    // depth, but never stay at ULTRA once the model is no longer ultra-fast.
    else targetDepth = Math.min(targetDepth, PIPELINE_DEPTH_MAX);
  }
  syncSlotCount();
  // If the buffer just expanded, start filling the new slot right away.
  if (targetDepth > previous) void refillPipeline();
}

/** Rotate the question angle per retry: each attempt probes a DIFFERENT
 *  aspect and subtopic instead of re-rolling the same one, so a bad first
 *  draft does not bias the retry into the same failure. */
function aspectAt(shift: number, offset: number): string {
  const count = QUESTION_ASPECTS.length;
  return QUESTION_ASPECTS[((shift + offset) % count + count) % count];
}

function focusAt(related: string[], shift: number, offset: number): string | undefined {
  if (related.length === 0) return undefined;
  return related[((shift + offset) % related.length + related.length) % related.length];
}

/** How many questions are ready in the pipeline (0–depth). */
export function bufferedCount(): number {
  return slots.filter((slot) => slot.status === "ready" && slot.question).length;
}

/** The question currently on screen, or null if none is ready yet. */
export function currentQuestion(): Question | null {
  const first = slots[0];
  return first && first.status === "ready" ? first.question : null;
}

/** The pre-generated next question, or null if still generating. */
export function nextQuestion(): Question | null {
  for (let i = 1; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot.status === "ready" && slot.question) return slot.question;
  }
  return null;
}

/** Whether a model is currently generating the next question. */
export function isGeneratingNext(): boolean {
  return generationInFlight || slots.some((slot) => slot.status === "generating");
}

/** Drop everything buffered (new session started elsewhere). Bumping the
 *  epoch makes any generation still in flight drop its result instead of
 *  writing stale-subject questions into the fresh pipeline. */
export function resetRelayPipeline(): void {
  pipelineEpoch += 1;
  slots = [];
  targetDepth = PIPELINE_DEPTH;
  pipelineSubject = "";
  pipelineDifficulty = null;
  cachedResearch = null;
  excludePrompts = [];
  facetIndex = 0;
  modelTurn = 0;
  generationInFlight = false;
  recentGenerationMs = [];
  consecutiveFailures = 0;
}

/** Configure the pipeline for a new subject/difficulty. */
export function configureRelayPipeline(params: Omit<RelayParams, "research"> & { research?: InternetResearch | null }): void {
  const key = params.subject.trim().toLocaleLowerCase();
  const isSameTopic = pipelineSubject === key && pipelineDifficulty === params.difficulty;
  if (!isSameTopic) {
    resetRelayPipeline();
    pipelineSubject = key;
    pipelineDifficulty = params.difficulty;
    pipelinePrimaryModel = params.primaryModel;
    cachedResearch = params.research ?? null;
    excludePrompts = [...new Set([...params.excludePrompts, ...loadAskedPrompts()])];
    facetIndex = 0;
    modelTurn = 0;
  } else {
    cachedResearch = params.research ?? cachedResearch;
    pipelinePrimaryModel = params.primaryModel ?? pipelinePrimaryModel;
    // Merge in any new excludes without losing existing ones.
    excludePrompts = [...new Set([...excludePrompts, ...params.excludePrompts])];
  }
  syncSlotCount();
}

/** Promote the next ready question to current and start filling the emptied
 *  slots behind it. Call this when the player submits an answer. Returns the
 *  promoted question (ready to show immediately) or null if nothing is ready. */
export function advanceToNext(): Question | null {
  const idx = slots.findIndex((slot, i) => i > 0 && slot.status === "ready" && slot.question);
  if (idx < 0) return null;

  // Promote the ready slot to current; the answered question at slots[0]
  // leaves the pipeline, then the array is padded back to targetDepth.
  const [promotedSlot] = slots.splice(idx, 1);
  slots.shift();
  slots.unshift(promotedSlot);
  syncSlotCount();

  // Persist the promoted question's prompt + fact for dedup. Fresh state per
  // question: drop all older question memory first, then keep only this one.
  // (Background refills record WITHOUT clearing — they must not wipe the
  // currently-served question's records.)
  const promoted = promotedSlot.question!;
  clearQuestionMemory();
  recordPrompt(promoted.prompt);
  const factKey = factKeyForQuestion(pipelineSubject, promoted.options[promoted.answer]);
  promoted.factKey = factKey;
  recordQuestionFact(pipelineSubject, factKey);

  // Start filling the emptied slot(s) in the background.
  void refillPipeline();

  return promoted;
}

/** Fill every empty slot behind the current question, in order, using the
 *  single resident model. Runs in the background while the player answers;
 *  never surfaces an error to the player (a slow background worker must stay
 *  quiet), but a slot that exhausts its attempt budget falls through to the
 *  zero-latency extractive floor instead of staying empty. */
async function refillPipeline(): Promise<void> {
  if (generationInFlight) return;
  if (!cachedResearch) return;

  const epoch = pipelineEpoch;
  generationInFlight = true;

  try {
    // Use the single resident model for these slots.
    const models = await resolvePipelineModels();
    if (models.length === 0) {
      markSlotsEmpty("No WebLLM models loaded", epoch);
      return;
    }
    const model = models[0];

    // Walk the slots and fill each empty one in order. Depth may have grown
    // while we wait on the model, so re-check the array length every round.
    let attempted = 0;
    let filled = 0;
    let pureModelSuccesses = 0;
    for (;;) {
      const idx = slots.findIndex((slot, i) => i > 0 && slot.status === "empty" && !slot.question);
      if (idx < 0 || epoch !== pipelineEpoch) break;
      attempted += 1;
      const outcome = await generateIntoSlot(idx, model, epoch);
      if (epoch !== pipelineEpoch) return; // reset happened mid-generation — drop everything
      if (outcome === "model") { filled += 1; pureModelSuccesses += 1; }
      else if (outcome === "extractive") filled += 1;
      else break; // "failed" — stop filling further slots; hammering a failing model only burns GPU time
    }

    // Only REAL attempts feed the failure signal: a no-op refill (every slot
    // already ready) must not look like a failure streak and contract depth.
    if (attempted > 0) consecutiveFailures = filled > 0 ? 0 : consecutiveFailures + 1;

    // Feed the adaptive-depth signal ONLY with pure-model durations; a slot
    // saved by the extractive floor means the model was slow, not fast.
    if (pureModelSuccesses > 0 && lastModelDurationMs !== null) {
      recentGenerationMs.push(lastModelDurationMs);
      if (recentGenerationMs.length > DEPTH_WINDOW * 2) recentGenerationMs.splice(0, recentGenerationMs.length - DEPTH_WINDOW * 2);
    }
  } catch {
    markSlotsEmpty("Generation failed", epoch);
    consecutiveFailures += 1;
  } finally {
    generationInFlight = false;
    // Depth adaptation runs AFTER the in-flight flag clears, so an expansion
    // (2 → 3 slots) can immediately kick a refill for the new slot instead of
    // being swallowed by the generationInFlight guard.
    if (epoch === pipelineEpoch) updateAdaptiveDepth();
  }
}

/** Write the failure state into every still-empty slot (epoch-guarded). */
function markSlotsEmpty(error: string, epoch: number): void {
  if (epoch !== pipelineEpoch) return;
  for (let i = 1; i < slots.length; i += 1) {
    const slot = slots[i];
    if (slot.status === "empty" && !slot.question) {
      slots[i] = { question: null, model: "", status: "empty", error };
    }
  }
}

/** Generate ONE question into slots[idx]. Returns how the slot was filled:
 *  "model" (resident model, validated), "extractive" (verified fallback), or
 *  "failed" (model attempts AND fallback exhausted — slot stays empty). */
async function generateIntoSlot(idx: number, model: string, epoch: number): Promise<"model" | "extractive" | "failed"> {
  // The depth may have contracted (and syncSlotCount popped the tail) while
  // this generation was awaited — never write past the end of the array.
  if (idx >= slots.length) return "failed";
  modelTurn += 1;

  slots[idx] = { question: null, model, status: "generating", error: null };

  // Build steering for this slot.
  const shift = facetIndex + modelTurn;
  facetIndex += 1;
  const related = cachedResearch!.relatedTerms.filter((term) => term.toLocaleLowerCase() !== pipelineSubject.toLocaleLowerCase());

  const queuedPrompts = slots.map((slot) => slot.question?.prompt).filter(Boolean) as string[];
  const exclude = [...new Set([...excludePrompts, ...loadAskedPrompts(), ...queuedPrompts])];
  const avoidFactKeys = [...new Set([...loadSubjectFacts(pipelineSubject)])];
  const usedCorrectAnswers = avoidFactKeys.map((key) => key.split("|").slice(1).join("|"));

  const generationStarted = nowMs();
  // Quiet attempts with ESCALATING angles: each retry probes a different
  // aspect and subtopic (aspectAt/focusAt) instead of re-rolling the same one,
  // so a bad first draft does not bias the retry into the same failure.
  let question: Question | null = null;
  for (let attemptIndex = 0; attemptIndex < SLOT_ATTEMPTS && !question; attemptIndex += 1) {
    try {
      const steer: QuestionSteer = {
        aspect: aspectAt(shift, attemptIndex),
        focus: focusAt(related, shift, attemptIndex),
        answerHint: (shift + attemptIndex) % 4,
        usedCorrectAnswers,
        avoidFactKeys,
      };
      const generated = await generateOneWithWebLLM(
        model,
        pipelineSubject,
        pipelineDifficulty!,
        cachedResearch!,
        exclude,
        shift + attemptIndex,
        attemptIndex >= 1, // reinforceTopic on retries — tell the model to self-correct
        steer,
      );
      question = generated;
    } catch { /* escalate the angle, then give up silently */ }
  }

  if (question) {
    lastModelDurationMs = nowMs() - generationStarted;
    noteTiming("slot.generate", lastModelDurationMs);
    const outcome = commitToSlot(idx, question, model, epoch, "model");
    // Semantic dedup runs AFTER the slot is committed: the embedding model
    // catches paraphrase-level repeats the lexical checks miss, but it must
    // never sit between the model and a ready question. If it flags this
    // question later, the still-unused slot is emptied and refilled.
    void dropIfSemanticDuplicate(idx, question, epoch, exclude);
    return outcome;
  }

  // ── Zero-latency extractive floor ──
  // The model exhausted its attempts. Rather than leave the player on a
  // loading state, fill the slot from ALREADY-FETCHED passages: ~1 ms of pure
  // string work, verified by construction (the answer is a verbatim substring
  // of the source sentence), deduped against the same prompts/facts the model
  // path uses. No model call, no network, no hallucination surface.
  const fallbackStarted = nowMs();
  const fallback = buildExtractiveFallback(cachedResearch!, pipelineSubject, pipelineDifficulty!, exclude, avoidFactKeys);
  if (fallback) {
    noteTiming("slot.extractive", nowMs() - fallbackStarted);
    return commitToSlot(idx, fallback, EXTRACTIVE_LABEL, epoch, "extractive");
  }

  // Epoch-guarded: a reset during generation replaced the slot array with a
  // fresh one — writing a stale failure into it would leave a ghost slot
  // that blocks refills for the NEW subject.
  if (epoch !== pipelineEpoch) return "failed";
  slots[idx] = { question: null, model, status: "empty", error: "Generation failed silently" };
  return "failed";
}

/** Persist dedup state and write a ready question into its slot (epoch-
 *  guarded: a reset during generation must not write stale content). */
function commitToSlot(idx: number, question: Question, modelLabel: string, epoch: number, _source: "model" | "extractive"): "model" | "extractive" | "failed" {
  if (epoch !== pipelineEpoch) return "failed";
  recordPrompt(question.prompt);
  const factKey = factKeyForQuestion(pipelineSubject, question.options[question.answer]);
  question.factKey = factKey;
  recordQuestionFact(pipelineSubject, factKey);
  slots[idx] = { question, model: modelLabel, status: "ready", error: null };
  return _source;
}

/** Background semantic dedup for a committed slot: empty it and refill when
 *  the embedding model says the question is a paraphrase of something already
 *  asked. Epoch- and identity-guarded so a promoted or reset slot is never
 *  touched. Best-effort — when embeddings are unavailable this is a no-op. */
function dropIfSemanticDuplicate(idx: number, question: Question, epoch: number, pool: string[]): void {
  void findSemanticDuplicate(question.prompt, pool.slice(-12))
    .then((duplicateOf) => {
      if (!duplicateOf || epoch !== pipelineEpoch) return;
      const slot = slots[idx];
      if (!slot || slot.status !== "ready" || slot.question?.id !== question.id) return;
      slots[idx] = emptySlot();
      void refillPipeline();
    })
    .catch(() => undefined);
}

/** Resolve the single resident model for the pipeline. */
function resolvePipelineModels(): string[] {
  const wanted = [...new Set([pipelinePrimaryModel])].filter(Boolean);
  const loaded = loadedWebLLMModels();
  const available = wanted.filter((m) => loaded.includes(m));
  return available.length > 0 ? available : loaded;
}

/** Seed the pipeline: generate the first question immediately with the primary model.
 *  Call this when starting a new subject. Returns the first question.
 *  When the model exhausts its attempt budget, the verified extractive floor
 *  answers instead of throwing — the player always gets a grounded question. */
export async function seedRelayPipeline(params: RelayParams): Promise<Question> {
  configureRelayPipeline(params);
  const epoch = pipelineEpoch;

  const models = await resolvePipelineModels();
  if (models.length === 0) throw new Error("No WebLLM models loaded.");

  const primaryModel = params.primaryModel;
  const model = models.includes(primaryModel) ? primaryModel : models[0];

  // Generate the first question directly (not via background slot).
  const shift = facetIndex;
  facetIndex += 1;
  const related = cachedResearch?.relatedTerms.filter((term) => term.toLocaleLowerCase() !== params.subject.toLocaleLowerCase()) ?? [];

  const exclude = [...new Set([...params.excludePrompts, ...loadAskedPrompts()])];
  const avoidFactKeys = [...new Set(loadSubjectFacts(params.subject))];
  const usedCorrectAnswers = avoidFactKeys.map((key) => key.split("|").slice(1).join("|"));

  const generationStarted = nowMs();
  let question: Question | null = null;
  let servedBy = model;
  let lastError: Error | null = null;
  // Three attempts with ESCALATING angles: each one uses the next research
  // facet, aspect and subtopic, so a single bad passage or model slip does
  // not kill the whole generation.
  for (let attemptIndex = 0; attemptIndex < 3 && !question; attemptIndex += 1) {
    try {
      const steer: QuestionSteer = {
        aspect: aspectAt(shift, attemptIndex),
        focus: focusAt(related, shift, attemptIndex),
        answerHint: (shift + attemptIndex) % 4,
        usedCorrectAnswers,
        avoidFactKeys,
      };
      const generated = await generateOneWithWebLLM(
        model,
        params.subject,
        params.difficulty,
        cachedResearch!,
        exclude,
        shift + attemptIndex,
        attemptIndex >= 1, // reinforceTopic on retries — tell the model to self-correct
        steer,
      );
      // Best-effort semantic dedup that never delays the first question: if
      // the embedding model is not resident yet it is warmed in the
      // background and the question is accepted on the lexical checks alone.
      const duplicateOf = await findSemanticDuplicateNonBlocking(generated.prompt, exclude.slice(-12));
      if (duplicateOf) continue;
      question = generated;
    } catch (caught) {
      lastError = caught instanceof Error ? caught : new Error(String(caught));
    }
  }

  if (question) {
    lastModelDurationMs = nowMs() - generationStarted;
    noteTiming("seed.generate", lastModelDurationMs);
  } else {
    // Zero-latency floor for the FIRST question too: a verified extractive
    // question beats an error screen whenever researched passages exist.
    const fallbackStarted = nowMs();
    const fallback = cachedResearch ? buildExtractiveFallback(cachedResearch, params.subject, params.difficulty, exclude, avoidFactKeys) : null;
    if (fallback) {
      noteTiming("seed.extractive", nowMs() - fallbackStarted);
      question = fallback;
      servedBy = EXTRACTIVE_LABEL;
    }
  }

  if (!question) {
    throw lastError ?? new Error("The local model could not generate a question.");
  }

  // Fresh state per question: the seeded first question starts a clean store.
  clearQuestionMemory();
  recordPrompt(question.prompt);
  const factKey = factKeyForQuestion(params.subject, question.options[question.answer]);
  question.factKey = factKey;
  recordQuestionFact(params.subject, factKey);

  // A reset during the awaits above must not write this question into a
  // pipeline that now belongs to a different subject. The caller still
  // receives (and may still show) the question — it was legitimately
  // generated and dedup-recorded — but the slot array stays clean.
  if (epoch === pipelineEpoch) {
    syncSlotCount();
    slots[0] = { question, model: servedBy, status: "ready", error: null };
    // Immediately start filling the queued slots in the background.
    void refillPipeline();
  }

  return question;
}

/** Status summary for UI display. Adds the adaptive depth and recent stage
 *  timings (genTiming ring) so a slow session can be attributed to a stage. */
export function pipelineStatus(): {
  currentModel: string | null;
  nextModel: string | null;
  nextStatus: RelaySlot["status"];
  nextError: string | null;
  depth: number;
  timings: StageTiming[];
} {
  const current = slots[0];
  const next = slots.length > 1 ? slots[1] : null;
  return {
    currentModel: current && current.question ? current.model : null,
    nextModel: next && (next.question || next.status === "generating") ? next.model : null,
    nextStatus: next ? next.status : "empty",
    nextError: next ? next.error : null,
    depth: targetDepth,
    timings: recentTimings(),
  };
}