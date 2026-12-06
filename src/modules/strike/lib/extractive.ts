/* Extractive question fallback for SageStrike — zero-latency, zero-hallucination.
 *
 * When the resident model fails its attempt budget (or a slot must be filled
 * while the model struggles), the relay pipeline still needs a question: this
 * builder lifts a sentence verbatim from an already-fetched research passage
 * and blanks exactly one fact out of it (year / quantity / named entity). The
 * correct answer is the exact text that was removed, so it is provably in the
 * source; distractors come from the same corpus so they are plausible but
 * wrong. No model call, no network — pure string work, ~1 ms. That is what
 * makes the fallback "zero-latency": the slot fills the instant the model
 * gives up instead of leaving the player on a loading state.
 *
 * Quality gates mirror parseSingleQuestion's shape rules (prompt length and
 * question mark, four distinct short options, non-leaking hint), and dedup
 * runs against the same exclude-prompts and fact fingerprints the model path
 * uses, so a fallback question can never repeat a served fact. Grounding is
 * by construction: the answer is a verbatim substring of the source sentence.
 *
 * (Sentence/entity helpers are adapted from the BrainForge extractive
 * builder; the two modules stay independent by design, so the proven logic
 * is duplicated rather than shared.)
 */
import type { Difficulty, Question } from "../types";
import type { InternetResearch } from "./internetResearch";
import { factKeyForQuestion } from "./quizGeneration";

const ABBR = ["Mr", "Mrs", "Ms", "Dr", "Prof", "Sr", "Jr", "St", "Mt", "No", "vs", "etc", "e.g", "i.e", "U.S", "U.K", "U.N", "ca", "approx", "Inc", "Ltd", "Co", "Gen", "Col", "Lt", "Capt", "Rev", "Hon", "Fr", "Gov", "Sen", "Rep"];
const CONNECT = new Set(["of", "the", "de", "da", "von", "van", "and", "du", "la", "le", "del", "di", "al", "bin", "ibn", "y", "e"]);
const MONTHS = new Set(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]);
const BAD_START = new Set([
  "The", "It", "In", "On", "At", "By", "For", "From", "With", "This", "That", "These", "Those", "He", "She", "They", "We", "His", "Her", "Its", "Their", "A", "An", "As", "After", "Before", "During", "However", "Although", "Many", "Most", "Some", "Other", "Since", "While", "When", "Where", "Which", "Who", "Today", "Both", "Each", "Several", "There", "Here", "Over", "Under", "Between", "Among", "Despite", "Because", "Unlike", "Like", "Within", "Without", "Through", "Such", "One", "Two", "Three", "Four", "Five", "First", "Second", "Third", "New", "Modern", "Early", "Late", "Later", "Also", "Then", "Thus", "According",
]);

const UNIT_RE = "(million|billion|trillion|thousand|percent|%|km|kilometres|kilometers|miles|mi|metres|meters|feet|ft|square kilometres|square kilometers|square miles|km2|km²|years|species|people|inhabitants|countries|members|episodes|languages|tonnes|tons|kg|kilograms|pounds|mph|km/h|hours|minutes|seconds|days|weeks|months|centuries|seasons|games|matches|goals|points|albums|films|books|volumes|chapters|players|teams|nations|states|provinces|islands|moons|planets|light-years|km/s)";

/* Wikipedia section headings leak into plain-text extracts ("Properties
 * Composition Solidified …") and would be extracted as "entities", producing
 * nonsense answer choices. An entity containing two or more common heading
 * words is a heading run, not an answer. */
const HEADING_WORDS = new Set([
  "properties", "composition", "formation", "history", "etymology", "geography", "climate",
  "ecology", "distribution", "biology", "references", "external", "notable", "examples",
  "types", "structure", "processes", "management", "research", "see", "also", "overview",
  "description", "characteristics", "occurrence", "significance", "impact", "effects",
]);

/** Source names must never leak into a player-facing question. */
const SOURCE_NAME_GUARD = /\b(?:wikipedia|wiktionary|wikibooks|open\s+library)\b/i;

function isHeadingRun(text: string): boolean {
  const words = text.toLowerCase().split(/\s+/);
  let hits = 0;
  for (const w of words) if (HEADING_WORDS.has(w)) hits += 1;
  return hits >= 2;
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** How many times `answer` occurs as a whole word in `sentence`. blank()
 *  replaces EVERY occurrence, so an answer occurring more than once would cut
 *  multiple holes and break the sentence's grammar. */
function occurrenceCount(sentence: string, answer: string): number {
  return (sentence.match(new RegExp(`\\b${esc(answer)}\\b`, "gi")) ?? []).length;
}

export function splitSentences(text: string): string[] {
  let t = text.replace(/\s+/g, " ").trim();
  for (const a of ABBR) t = t.replace(new RegExp(`\\b${a.replace(/\./g, "\\.")}\\.`, "g"), `${a.replace(/\./g, "§")}§`);
  t = t.replace(/(\d)\.(\d)/g, "$1§$2");
  const parts = t.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/);
  return parts
    .map((s) => s.replace(/§/g, ".").replace(/\(\s*[;,:]\s*/g, "(").replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ").trim())
    .filter((s) => s.length >= 45 && s.length <= 240 && /[.!?]$/.test(s) && !/may refer to|:$|^[a-z]|\[|\]/.test(s) && s.split(" ").length >= 8);
}

interface Entity {
  text: string;
  words: number;
}

function entitiesIn(sentence: string): Entity[] {
  const tokens = sentence.split(" ");
  const out: Entity[] = [];
  let i = 0;
  while (i < tokens.length) {
    const core = tokens[i].replace(/^[("“']+|[)"”',.;:!?]+$/g, "");
    if (/^[A-Z][A-Za-z'’\-]+$/.test(core) && !MONTHS.has(core)) {
      const span = [core];
      let j = i + 1;
      while (j < tokens.length) {
        const nxt = tokens[j].replace(/^[("“']+|[)"”',.;:!?]+$/g, "");
        const ended = /[.;:!?]$/.test(tokens[j - 1]);
        if (ended) break;
        if (/^[A-Z][A-Za-z'’\-]+$/.test(nxt) && !MONTHS.has(nxt)) {
          span.push(nxt);
          j++;
        } else if (CONNECT.has(nxt) && j + 1 < tokens.length && /^[A-Z]/.test(tokens[j + 1].replace(/^[("“']+/, ""))) {
          span.push(nxt);
          j++;
        } else break;
      }
      while (span.length && CONNECT.has(span[span.length - 1])) span.pop();
      while (span.length && BAD_START.has(span[0])) span.shift();
      const text = span.join(" ");
      const sentenceStart = i === 0;
      const noisy = span.length === 1 && (/['’]s$/.test(text) || /ly$/.test(text) || text.length < 4);
      if (text && !noisy && !(sentenceStart && span.length === 1) && text.length >= 3 && text.length <= 40 && !/^\d/.test(text) && !isHeadingRun(text)) {
        out.push({ text, words: span.length });
      }
      i = Math.max(j, i + 1);
    } else i++;
  }
  return out;
}

function blank(sentence: string, answer: string): string {
  return sentence.replace(new RegExp(`\\b${esc(answer)}\\b`, "g"), "______");
}

function fmtNumber(orig: string, factor: number): string {
  const hasComma = orig.includes(",");
  const dec = (orig.split(".")[1] ?? "").length;
  const n = parseFloat(orig.replace(/,/g, "")) * factor;
  let out: string;
  if (dec > 0) out = n.toFixed(dec);
  else out = String(Math.round(n));
  if (hasComma || (dec === 0 && n >= 10000)) out = Number(out).toLocaleString("en-US");
  return out;
}

function shuffle<T>(a: T[]): T[] {
  return [...a].sort(() => Math.random() - 0.5);
}

function normalizeFact(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();
}

function cleanTitle(title: string): string {
  return title.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

type CandidateKind = "year" | "number" | "entity";

interface Candidate {
  kind: CandidateKind;
  sentence: string;
  answer: string;
  options: string[];
  passage: { title: string; url: string };
}

const HINTS: Record<CandidateKind, string> = {
  year: "Think about the decade and era this event belongs to.",
  number: "Estimate the scale of the quantity before comparing the options.",
  entity: "The name refers to a specific person, place, or organization tied to the sentence.",
};

function makeQuestion(c: Candidate, subject: string, difficulty: Difficulty): Question | null {
  const about = cleanTitle(c.passage.title) || subject;
  const head =
    c.kind === "year"
      ? `Which year completes this fact about ${about}?`
      : c.kind === "number"
        ? `Which figure completes this fact about ${about}?`
        : `Which name completes this fact about ${about}?`;
  const prompt = `${head} “${blank(c.sentence, c.answer)}”`;

  // Shape gates mirroring parseSingleQuestion's model-output rules, so a
  // fallback question is held to the same standards as a generated one.
  if (prompt.length < 16 || !prompt.includes("?")) return null;
  const options = shuffle(c.options);
  if (options.length !== 4) return null;
  if (new Set(options.map((o) => o.toLocaleLowerCase())).size !== 4) return null;
  if (options.some((o) => !o.trim() || o.length > 48 || o.split(/\s+/).length > 6)) return null;
  const answer = options.indexOf(c.answer);
  if (answer < 0) return null;
  const hint = HINTS[c.kind];
  if (hint.length < 10 || hint.toLocaleLowerCase().includes(c.answer.toLocaleLowerCase())) return null;
  const explanation = `${about}: ${c.sentence}`;
  if (explanation.length < 18) return null;

  const runId = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return {
    id: `custom-${runId}`,
    category: "Custom",
    subject,
    sources: [{ title: c.passage.title, url: c.passage.url }],
    difficulty,
    prompt,
    options: options as [string, string, string, string],
    answer,
    hint,
    explanation,
  };
}

/** Build ONE verified extractive question from already-fetched research.
 *  Synchronous and fast (~1 ms): the answer is a verbatim substring of a
 *  source sentence by construction, so no model or network call is involved.
 *  Returns null when the corpus is exhausted or everything duplicates an
 *  excluded prompt / spent fact — the caller then treats the slot as failed. */
export function buildExtractiveFallback(
  research: InternetResearch,
  subject: string,
  difficulty: Difficulty,
  excludePrompts: string[] = [],
  avoidFactKeys: string[] = []
): Question | null {
  const passages = research.passages.filter((p) => p.text && p.text.trim().length >= 60);
  if (passages.length === 0) return null;

  const hard = difficulty >= 3;
  const easy = difficulty <= 2;
  const thisYear = new Date().getFullYear();

  const perPassage = passages.map((passage) => ({ passage, sentences: splitSentences(passage.text) }));

  // Corpus-wide entity pool for plausible distractors.
  const entityPool = new Map<string, number>();
  for (const { sentences } of perPassage) {
    for (const sen of sentences) {
      for (const e of entitiesIn(sen)) entityPool.set(e.text, Math.max(entityPool.get(e.text) ?? 0, e.words));
    }
  }

  const excludedPrompts = new Set(excludePrompts.map(normalizeFact));
  const excludedFacts = new Set(avoidFactKeys);
  const usedAnswers = new Set<string>();
  const candidates: Candidate[] = [];

  for (const { passage, sentences } of perPassage) {
    const titleWords = new Set(cleanTitle(passage.title).toLowerCase().split(/\s+/));
    for (const sen of sentences) {
      if (SOURCE_NAME_GUARD.test(sen)) continue;

      // 1) Year — jittered real years make plausible distractors.
      const years = Array.from(sen.matchAll(/\b(1[0-9]{3}|20[0-2][0-9])\b/g)).map((m) => m[1]);
      if (years.length) {
        const y = parseInt(years[0], 10);
        const used = new Set(years);
        const spread = easy ? [5, 60] : hard ? [1, 9] : [2, 25];
        const opts = new Set<string>();
        let guard = 0;
        while (opts.size < 3 && guard++ < 60) {
          const k = spread[0] + Math.floor(Math.random() * (spread[1] - spread[0] + 1));
          const cand = Math.random() < 0.5 ? y - k : y + k;
          if (cand > 0 && cand <= thisYear + 2 && !used.has(String(cand))) opts.add(String(cand));
        }
        if (opts.size === 3 && occurrenceCount(sen, years[0]) === 1) {
          candidates.push({ kind: "year", sentence: sen, answer: years[0], options: [years[0], ...opts], passage });
        }
      }

      // 2) Quantity with unit — scaled variants as distractors.
      const num = sen.match(new RegExp(`\\b(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)\\s?${UNIT_RE}\\b`, "i"));
      if (num && !/^(1[0-9]{3}|20[0-2][0-9])$/.test(num[1]) && occurrenceCount(sen, num[1]) === 1) {
        const factors = hard ? [0.8, 1.25, 1.5, 0.6, 2] : [0.5, 2, 3, 0.25, 1.5];
        const opts = new Set<string>();
        for (const f of shuffle(factors)) {
          const v = fmtNumber(num[1], f);
          if (v !== num[1] && v !== "0") opts.add(v);
          if (opts.size === 3) break;
        }
        if (opts.size === 3) {
          candidates.push({ kind: "number", sentence: sen, answer: num[1], options: [num[1], ...opts], passage });
        }
      }

      // 3) Named entity — other real corpus entities as distractors.
      const ents = entitiesIn(sen).filter((e) => !e.text.toLowerCase().split(/\s+/).some((w) => titleWords.has(w)));
      for (const e of shuffle(ents).slice(0, 2)) {
        if (occurrenceCount(sen, e.text) !== 1) continue;
        const pool = shuffle(
          Array.from(entityPool.entries())
            .filter(([t, w]) =>
              t !== e.text &&
              Math.abs(w - e.words) <= 1 &&
              !sen.toLowerCase().includes(t.toLowerCase()) &&
              !t.toLowerCase().includes(e.text.toLowerCase()) &&
              !e.text.toLowerCase().includes(t.toLowerCase())
            )
            .map(([t]) => t)
        );
        const opts = pool.slice(0, 3);
        if (opts.length === 3) {
          candidates.push({ kind: "entity", sentence: sen, answer: e.text, options: [e.text, ...opts], passage });
          break;
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  // Shuffled pick so successive fallbacks do not always drain the same
  // sentence first; dedup gates reject spent facts and repeated prompts.
  for (const c of shuffle(candidates)) {
    const factKey = factKeyForQuestion(subject, c.answer);
    if (excludedFacts.has(factKey)) continue;
    if (usedAnswers.has(c.answer.toLowerCase())) continue;
    const question = makeQuestion(c, subject, difficulty);
    if (!question) continue;
    if (excludedPrompts.has(normalizeFact(question.prompt))) continue;
    usedAnswers.add(c.answer.toLowerCase());
    return question;
  }
  return null;
}
