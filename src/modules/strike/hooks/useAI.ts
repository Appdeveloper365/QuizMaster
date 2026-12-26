import { useCallback, useEffect, useRef, useState } from "react";
import {
  askOpenRouter,
  askWebLLM,
  generateOneWithOpenRouter,
  generateOneWithWebLLM,
  getErrorMessage,
  isWebLLMCached,
  isStrikeModelBusy,
  loadWebLLM,
  probeWebGPUAdapter,
  restoreResidentWebLLM,
  webLLMReady,
  supportsWebGPU,
  WEBLLM_MODELS,
} from "../lib/ai";
import { fetchInternetResearch } from "../lib/internetResearch";
import {
  advanceToNext,
  bufferedCount,
  configureRelayPipeline,
  currentQuestion,
  nextQuestion,
  isGeneratingNext,
  pipelineStatus,
  resetRelayPipeline,
  seedRelayPipeline,
} from "../lib/questionPipeline";
import { loadAISettings, loadAskedPrompts, loadOpenRouterKey, loadSubjectFacts, recordPrompt, recordQuestionFact, saveAISettings, saveOpenRouterKey, loadQuestionHistory, saveQuestionHistory, clearQuestionMemory } from "../lib/storage";
import { QUESTION_ASPECTS, factKeyForQuestion } from "../lib/quizGeneration";
import { findSemanticDuplicateNonBlocking } from "@/shared/embeddings";
import { isSharedEngineBroken, clearSharedEngineBroken, isSharedEngineReady, sweepRetiredResidentModels } from "@/shared/webllmEngine";
import type { AIProgress, AIProvider, AISettings, Difficulty, HintResult, Question, QuestionHistoryItem } from "../types";

interface NetworkInformation { saveData?: boolean; effectiveType?: string; }

/** Persist the model's last status so a remount restores it instead of
 *  flashing "idle" (BrainForge's bf_precache_v1 pattern, simplified). */
function persistModelStatus(model: string, text: string) {
  try {
    localStorage.setItem("qm_strike_model_v1", JSON.stringify({ model, text, at: Date.now() }));
  } catch { /* private contexts — best-effort */ }
}

export type GenerationType = "new" | "repeat";

export function useAI() {
  const [settings, setSettings] = useState<AISettings>(() => loadAISettings());
  const [apiKey, setApiKeyState] = useState(() => loadOpenRouterKey(loadAISettings().rememberKey));
  const [progress, setProgress] = useState<AIProgress>(() => {
    // Persisted status (BrainForge's design): a remount restores what the
    // model was doing last session instead of flashing "idle" while a load
    // may already be running elsewhere.
    const model = loadAISettings().webllmModel;
    if (!supportsWebGPU()) {
      return { status: "unsupported", progress: 0, text: "WebGPU unavailable · cloud and offline helpers still work", model };
    }
    try {
      const raw = localStorage.getItem("qm_strike_model_v1");
      if (raw) {
        const saved = JSON.parse(raw) as { model?: string; text?: string };
        if (saved.model === model && saved.text) {
          return { status: "idle", progress: 0, text: saved.text, model };
        }
      }
    } catch { /* best-effort */ }
    return { status: "idle", progress: 0, text: "Helper will warm up in the background", model };
  });
  const [busy, setBusy] = useState(false);
  const [generationStage, setGenerationStage] = useState("");
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [generationType, setGenerationType] = useState<GenerationType>("new");
  const loadingRef = useRef(false);
  /** True when the shared engine hit a GPU-process-level failure: another
   *  load cannot succeed until the page restarts (offer "Restart AI engine"). */
  const [engineBroken, setEngineBroken] = useState(() => isSharedEngineBroken());

  useEffect(() => { saveAISettings(settings); }, [settings]);

  // Keep the UI in sync with the shared engine after foreground returns.
  // The broker revalidates the engine on visibilitychange; when that
  // revalidation fails (GPU process gone) it sets the broken flag — refresh
  // the local state so the "Restart AI engine" button appears instead of the
  // app silently believing the model is still loaded.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      // Give the broker's own revalidate a moment to finish, then sync.
      window.setTimeout(() => {
        setEngineBroken(isSharedEngineBroken());
        if (isSharedEngineReady([settings.webllmModel])) {
          setProgress((prev) =>
            prev.status === "ready" ? prev : { status: "ready", progress: 1, text: "Ready on this device · persistent cache active", model: settings.webllmModel }
          );
        }
      }, 1200);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [settings.webllmModel]);

  // Surface Apple Background Assets pack download progress (iOS 26+): the
  // native plugin streams fractions per model; relay them into the progress
  // text so the UI shows real pack-download percentages instead of sitting
  // on "Downloading & caching model… 0%".
  //
  // The listener lives in @/shared/backgroundAssets (subscribed ONCE per
  // page, throttled to moved-progress events) and rebroadcasts through a
  // "qm-pack-progress" window event — this hook only renders it. Throttling
  // matters: every raw relay event used to re-render the whole tree, and a
  // re-render storm during the ~1 GB download is exactly the memory churn
  // that jetsam-killed the web-content process at ~50%.
  useEffect(() => {
    const onPackProgress = (event: Event) => {
      const data = (event as CustomEvent<{ modelId: string; progress: number; error?: string }>).detail;
      if (!data || data.modelId !== loadAISettings().webllmModel) return;
      setProgress((prev) =>
        prev.model === data.modelId && prev.status !== "ready" && prev.status !== "error"
          ? {
              ...prev,
              progress: data.error ? 0 : data.progress,
              text: data.error
                ? `Model pack download failed: ${data.error}`
                : `Downloading model pack via Background Assets… ${Math.round(data.progress * 100)}%`,
            }
          : prev
      );
    };
    window.addEventListener("qm-pack-progress", onPackProgress);
    return () => window.removeEventListener("qm-pack-progress", onPackProgress);
  }, []);

  const updateSettings = useCallback((patch: Partial<AISettings>) => {
    setSettings((current) => ({ ...current, ...patch, ...(patch.webllmModel ? { modelCustomized: true } : {}) }));
    setError("");
  }, []);

  const setGenerationTypeValue = useCallback((type: GenerationType) => {
    setGenerationType(type);
    setError("");
  }, []);

  const setApiKey = useCallback((key: string, remember = settings.rememberKey) => {
    setApiKeyState(key);
    saveOpenRouterKey(key, remember);
  }, [settings.rememberKey]);

  /** Toggle "save API key locally for future play": persists the setting and
   *  immediately moves the current key between localStorage (remembered) and
   *  sessionStorage (this session only). */
  const setRememberKey = useCallback((remember: boolean) => {
    setSettings((current) => ({ ...current, rememberKey: remember }));
    setApiKeyState((currentKey) => {
      saveOpenRouterKey(currentKey, remember);
      return currentKey;
    });
  }, []);

  /** Explicitly save the key that is in the field right now: turns the
   *  "remember" setting on (if it was off) and persists the current key to
   *  localStorage. Powers the visible "Save key" button so users never have
   *  to discover the checkbox to make the key stick. */
  const saveKeyNow = useCallback(() => {
    setSettings((current) => ({ ...current, rememberKey: true }));
    setApiKeyState((currentKey) => {
      saveOpenRouterKey(currentKey, true);
      return currentKey;
    });
  }, []);

  const preload = useCallback(async (model = settings.webllmModel) => {
    if (!supportsWebGPU()) {
      const message = "WebGPU is unavailable on this device or browser. Use OpenRouter, or the offline hint bank instead.";
      setProgress({ status: "unsupported", progress: 0, text: message, model });
      throw new Error(message);
    }
    // Callers that just changed settings pass the fresh value explicitly —
    // this callback still closes over the previous render's `settings`.
    const models = [model];
    // Already resident (or a load is already in flight ANYWHERE — this hook,
    // the shared broker, or a restore)? Done. Without this guard a second
    // preload starts a SECOND CreateMLCEngine next to the first — two weight
    // sets in the GPU process at once, which is what exceeded WKWebView's
    // memory ceiling and crashed the iPhone 14 Pro Max.
    if (webLLMReady(models) || loadingRef.current || isStrikeModelBusy()) {
      setProgress({ status: "ready", progress: 1, text: "Ready on this device · persistent cache active", model });
      return;
    }
    loadingRef.current = true;
    setError("");
    setProgress({ status: "loading", progress: 0, text: "Checking the local model cache…", model });
    try {
      await loadWebLLM(models, (value, text) => {
        setProgress({ status: value >= 1 ? "ready" : "loading", progress: value, text, model });
        persistModelStatus(model, text);
      });
      clearSharedEngineBroken();
      setEngineBroken(false);
      setProgress({ status: "ready", progress: 1, text: "Ready on this device · persistent cache active", model });
      persistModelStatus(model, "Ready on this device · persistent cache active");
    } catch (caught) {
      const message = getErrorMessage(caught, "The local model could not be loaded.");
      setEngineBroken(isSharedEngineBroken());
      setProgress({ status: "error", progress: 0, text: message, model });
      setError(message);
      persistModelStatus(model, message);
      throw new Error(message);
    } finally {
      loadingRef.current = false;
    }
  }, [settings.webllmModel]);

  useEffect(() => {
    let active = true;
    void (async () => {
      if (!settings.autoPreload || !supportsWebGPU()) return;
      // Retired-model sweep: a persisted resident target of only retired
      // models (e.g. Gemma 4 E2B from an earlier build) must not be restored
      // next to the current default. (Forge runs the same sweep at its boot.)
      sweepRetiredResidentModels();
      // Real adapter probe (BrainForge's design): `navigator.gpu` alone is
      // not proof WebGPU works. Ask for an actual adapter before committing
      // to a 2.7 GB load — a false "idle" beats a doomed load that tears
      // down a healthy engine.
      if (!(await probeWebGPUAdapter())) {
        if (active) setProgress({ status: "unsupported", progress: 0, text: "WebGPU unavailable · cloud and offline helpers still work", model: settings.webllmModel });
        return;
      }
      if (!active) return;
      const connection = (navigator as Navigator & { connection?: NetworkInformation }).connection;
      if (connection?.saveData) {
        if (active) setProgress({ status: "idle", progress: 0, text: "Auto-download paused because Data Saver is on", model: settings.webllmModel });
        return;
      }
      // Keep the model resident across reloads/restarts: when the shared
      // engine is empty but the SAME model was loaded last session, load it
      // straight back (the broker persists the resident model set) instead of
      // waiting for the user to tap Generate.
      if (webLLMReady([settings.webllmModel])) {
        if (active) setProgress({ status: "ready", progress: 1, text: "Ready on this device · persistent cache active", model: settings.webllmModel });
        return;
      }
      const restored = await restoreResidentWebLLM((value, text) => {
        if (active) setProgress({ status: value >= 1 ? "ready" : "loading", progress: value, text, model: settings.webllmModel });
      }).catch(() => null);
      if (active && restored) {
        clearSharedEngineBroken();
        setEngineBroken(false);
        setProgress({ status: "ready", progress: 1, text: "Ready on this device · restored from last session", model: settings.webllmModel });
        return;
      }
      try {
        const cached = await isWebLLMCached(settings.webllmModel);
        if (active && cached) setProgress({ status: "idle", progress: 0, text: "Model found in cache · loading into WebGPU…", model: settings.webllmModel });
      } catch { /* loadWebLLM will report any actual cache error */ }
      if (active) void preload(settings.webllmModel).catch(() => undefined);
    })();
    return () => { active = false; };
  }, []);

  const testConnection = useCallback(async () => {
    setTesting(true);
    setError("");
    try {
      const emptyQuestion: Question = { id: "test", category: "Logic", difficulty: 1, prompt: "Connection test", options: ["A", "B", "C", "D"], answer: 0, hint: "", explanation: "" };
      await askOpenRouter(apiKey, settings.openRouterModel, emptyQuestion, true);
      return true;
    } catch (caught) {
      const message = getErrorMessage(caught, "Connection test failed.");
      setError(message);
      throw new Error(message);
    } finally { setTesting(false); }
  }, [apiKey, settings.openRouterModel]);

  const getHint = useCallback(async (question: Question, override?: AIProvider): Promise<HintResult> => {
    const provider = override ?? settings.provider;
    setBusy(true);
    setError("");
    try {
      if (provider === "offline") {
        return question.category === "Custom"
          ? { text: question.hint, source: "Saved with AI-generated question · no new request", isAI: true }
          : { text: question.hint, source: "Offline hint bank", isAI: false };
      }
      if (provider === "webllm") {
        if (!webLLMReady([settings.webllmModel]) || progress.status !== "ready") {
          if (!isStrikeModelBusy()) await preload(settings.webllmModel);
        }
        const text = await askWebLLM(settings.webllmModel, question);
        return { text, source: WEBLLM_MODELS.find((item) => item.id === settings.webllmModel)?.name ?? "WebLLM", isAI: true };
      }
      const text = await askOpenRouter(apiKey, settings.openRouterModel, question);
      return { text, source: `OpenRouter · ${settings.openRouterModel.split("/").pop()}`, isAI: true };
    } catch (caught) {
      const message = getErrorMessage(caught, "The helper could not create a hint.");
      setError(message);
      throw new Error(message);
    } finally { setBusy(false); }
  }, [apiKey, preload, progress, settings]);

  /** Generate a brand-new question using the relay pipeline (Type 1). */
  const generateNewQuestion = useCallback(async (
    subject: string,
    difficulty: Difficulty,
    excludePrompts: string[] = [],
    facetIndex = 0
  ): Promise<Question> => {
    if (settings.provider === "webllm") {
      // Align the relay pipeline with the current subject/difficulty before
      // reading from it. Without this, advanceToNext() can promote a question
      // that was pre-generated for a different subject, recycling stale content.
      const persisted = loadAskedPrompts();
      const exclude = [...new Set([...excludePrompts, ...persisted])];
      configureRelayPipeline({
        subject,
        difficulty,
        excludePrompts: exclude,
        facetIndex,
        primaryModel: settings.webllmModel,
        research: null,
      });

      // A question is already waiting from the relay pipeline — deliver it instantly and refill.
      const pregenerated = advanceToNext();
      if (pregenerated) return pregenerated;

      // No question ready yet — seed the pipeline with the first question.
      setBusy(true);
      setError("");
      setGenerationStage("Consulting curated sources (encyclopedia, dictionaries, atlas)…");
      try {
        const requireInternet = true;
        // Research and model loading are independent slow stages: start both
        // now and await them together, so the model loads while the sources
        // are being fetched instead of strictly after.
        const researchPromise = fetchInternetResearch(subject).then((value) => {
          setGenerationStage(`Grounded in ${value.sources.length} sources · writing first question…`);
          return value;
        });
        const modelPromise = webLLMReady([settings.webllmModel]) && progress.status === "ready"
          ? Promise.resolve()
          : (setGenerationStage("Loading local WebLLM model…"), preload(settings.webllmModel));

        const [researchResult, modelResult] = await Promise.allSettled([researchPromise, modelPromise]);
        if (researchResult.status === "rejected" && requireInternet) throw researchResult.reason;
        if (modelResult.status === "rejected") {
          throw new Error(getErrorMessage(modelResult.reason, "The local model could not be loaded."));
        }
        const research = researchResult.status === "fulfilled" ? researchResult.value : null;

        if (settings.provider === "webllm") {
          if (!research) throw new Error("WebLLM needs live internet sources to avoid hallucinations. Check your connection.");

          const question = await seedRelayPipeline({
            subject,
            difficulty,
            excludePrompts: exclude,
            facetIndex,
            primaryModel: settings.webllmModel,
            research,
          });
          return question;
        }
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : "Generation failed.");
        throw caught;
      } finally {
        setGenerationStage("");
        setBusy(false);
      }
    }

    // Non-WebLLM providers (OpenRouter, offline) — direct generation.
    setBusy(true);
    setError("");
    setGenerationStage("Consulting curated sources (encyclopedia, dictionaries, atlas)…");
    try {
      const requireInternet = false;
      const persisted = loadAskedPrompts();
      const exclude = [...new Set([...excludePrompts, ...persisted])];
      const avoidFactKeys = [...new Set(loadSubjectFacts(subject))];
      let research = null;
      try {
        research = await fetchInternetResearch(subject);
        setGenerationStage(`Grounded in ${research.sources.length} sources · writing question…`);
      } catch (caught) {
        if (requireInternet) throw caught;
      }

      const shift = facetIndex;
      const aspect = QUESTION_ASPECTS[((shift % QUESTION_ASPECTS.length) + QUESTION_ASPECTS.length) % QUESTION_ASPECTS.length];
      const related = research?.relatedTerms.filter((term) => term.toLocaleLowerCase() !== subject.toLocaleLowerCase()) ?? [];
      const focus = related.length ? related[((shift % related.length) + related.length) % related.length] : undefined;
      const steer = {
        aspect,
        focus,
        answerHint: ((shift % 4) + 4) % 4,
        usedCorrectAnswers: avoidFactKeys.map((key) => key.split("|").slice(1).join("|")),
        avoidFactKeys,
      };

      const generated = await generateOneWithOpenRouter(apiKey, settings.openRouterModel, subject, difficulty, research, exclude, shift, false, steer);
      if (await findSemanticDuplicateNonBlocking(generated.prompt, exclude.slice(-12))) {
        const retry = await generateOneWithOpenRouter(apiKey, settings.openRouterModel, subject, difficulty, research, exclude, shift + 1, false, { ...steer, answerHint: (shift + 1) % 4 });
        // Fresh state per question: drop all older question memory, then keep
        // only this question's records.
        clearQuestionMemory();
        recordPrompt(retry.prompt);
        const retryFactKey = factKeyForQuestion(subject, retry.options[retry.answer]);
        retry.factKey = retryFactKey;
        recordQuestionFact(subject, retryFactKey);
        return retry;
      }
      clearQuestionMemory();
      recordPrompt(generated.prompt);
      const factKey = factKeyForQuestion(subject, generated.options[generated.answer]);
      generated.factKey = factKey;
      recordQuestionFact(subject, factKey);
      return generated;
    } catch (caught) {
      const message = getErrorMessage(caught, "The provider could not generate this question.");
      setError(message);
      throw caught;
    } finally {
      setGenerationStage("");
      setBusy(false);
    }
  }, [apiKey, preload, progress, settings]);

  /** Re-generate a previous question from history with same subject/difficulty but different wording (Type 2). */
  const repeatPreviousQuestion = useCallback(async (
    previous: QuestionHistoryItem,
    difficulty: Difficulty,
    excludePrompts: string[] = [],
    facetIndex = 0
  ): Promise<Question> => {
    // Clear any stale relay-pipeline state left from "new" mode generation so
    // a subsequent switch back to "new" mode can't serve a pre-generated
    // question from a different subject.
    resetRelayPipeline();

    setBusy(true);
    setError("");
    setGenerationStage("Re-generating previous question with fresh wording…");
    try {
      const subject = previous.subject;
      // Research and (for WebLLM) model loading are independent slow stages:
      // start both up front and await them together.
      const researchPromise = fetchInternetResearch(subject);
      const needsModelLoad = settings.provider === "webllm" && !(webLLMReady([settings.webllmModel]) && progress.status === "ready");
      if (needsModelLoad) setGenerationStage("Loading local WebLLM model…");
      const modelPromise = needsModelLoad ? preload(settings.webllmModel) : Promise.resolve();
      const research = await Promise.all([researchPromise, modelPromise]).then(([value]) => value);
      const persisted = loadAskedPrompts();
      const exclude = [...new Set([...excludePrompts, ...persisted, previous.prompt])];
      const avoidFactKeys = [...new Set(loadSubjectFacts(subject))];

      // Use a deterministic facet index so consecutive repeats always take a
      // different angle/subtopic instead of potentially colliding on Date.now().
      const shift = facetIndex % QUESTION_ASPECTS.length;
      const aspect = QUESTION_ASPECTS[shift];
      const related = research.relatedTerms.filter((term) => term.toLocaleLowerCase() !== subject.toLocaleLowerCase());
      const focus = related.length ? related[shift % related.length] : undefined;
      const steer = {
        aspect,
        focus,
        answerHint: shift % 4,
        usedCorrectAnswers: avoidFactKeys.map((key) => key.split("|").slice(1).join("|")),
        avoidFactKeys,
      } as const;

      let generated: Question;
      if (settings.provider === "webllm") {
        generated = await generateOneWithWebLLM(
          settings.webllmModel,
          subject,
          difficulty,
          research,
          exclude,
          shift,
          false,
          steer,
        );
      } else {
        generated = await generateOneWithOpenRouter(apiKey, settings.openRouterModel, subject, difficulty, research, exclude, shift, false, steer);
      }

      // Fresh state per question: drop all older question memory (history,
      // dedup prompts, fact memory), then keep only this question's records.
      clearQuestionMemory();
      recordPrompt(generated.prompt);
      const factKey = factKeyForQuestion(subject, generated.options[generated.answer]);
      generated.factKey = factKey;
      recordQuestionFact(subject, factKey);

      // Save this re-generated question to history too.
      const history = loadQuestionHistory();
      saveQuestionHistory([{
        id: generated.id,
        subject: generated.subject ?? subject,
        prompt: generated.prompt,
        options: generated.options,
        answer: generated.answer,
        explanation: generated.explanation,
        sources: generated.sources,
        createdAt: Date.now(),
      }, ...history]);

      return generated;
    } catch (caught) {
      const message = getErrorMessage(caught, "Could not re-generate the previous question.");
      setError(message);
      throw caught;
    } finally {
      setGenerationStage("");
      setBusy(false);
    }
  }, [apiKey, preload, progress, settings]);

  /** Main entry point used by App.tsx — dispatches based on generation type. */
  const generateSingleQuestion = useCallback(async (
    subject: string,
    difficulty: Difficulty,
    excludePrompts: string[] = [],
    facetIndex = 0
  ): Promise<Question> => {
    if (generationType === "repeat") {
      // For repeat mode, the caller must pass a previous question in excludePrompts[0] as a JSON string
      // or we look up from history. For now, fall back to new generation if no previous is available.
      const history = loadQuestionHistory();
      if (history.length > 0) {
        return repeatPreviousQuestion(history[0], difficulty, excludePrompts, facetIndex);
      }
      // No history — fall through to new generation.
    }
    return generateNewQuestion(subject, difficulty, excludePrompts, facetIndex);
  }, [generationType, generateNewQuestion, repeatPreviousQuestion]);

  /** Get the next pre-generated question from the relay pipeline (called after user answers). */
  const takeNextQuestion = useCallback((): Question | null => {
    if (settings.provider !== "webllm") return null;
    const question = advanceToNext();
    return question;
  }, []);

  return {
    settings,
    updateSettings,
    apiKey,
    setApiKey,
    setRememberKey,
    saveKeyNow,
    progress,
    engineBroken,
    preload,
    busy,
    generationStage,
    generationType,
    setGenerationType: setGenerationTypeValue,
    testing,
    error,
    setError,
    testConnection,
    getHint,
    generateSingleQuestion,
    generateNewQuestion,
    repeatPreviousQuestion,
    takeNextQuestion,
    bufferedCount,
    currentQuestion,
    nextQuestion,
    isGeneratingNext,
    pipelineStatus,
    resetRelayPipeline,
  };
}
