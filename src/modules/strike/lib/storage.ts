import type { AISettings, Profile, QuestionHistoryItem } from "../types";
import { getStrikeDefaultModelId, isIOSPlatform, STRIKE_IOS_MODEL_ID } from "./modelConfig";

const PROFILE_KEY = "sagestrike.profile.v1";
const SETTINGS_KEY = "sagestrike.ai.v1";
// NOTE: the OpenRouter key is stored unencrypted in local/session storage
// (app-scoped on the Android WebView). It is sent only to OpenRouter.
const KEY_KEY = "sagestrike.openrouter.key";

/**
 * Retired on-device model ids (previous defaults). A saved model from this
 * set was never an explicit user choice — it was the default of an older
 * build — so it migrates to the current default instead of being honored as
 * a "customized" pick. Without this, modelCustomized:true (set whenever the
 * model was ever picked) pins the retired Gemma 4 E2B and a SECOND model
 * gets downloaded/loaded next to Qwen3.5-2B.
 */
const RETIRED_MODEL_IDS = new Set(["gemma-4-E2B-it-q4f16_1-MLC"]);

export const DEFAULT_PROFILE: Profile = {
  xp: 0,
  unlockedLevel: 1,
  completed: {},
  games: 0,
  totalCorrect: 0,
  totalAnswered: 0,
  bestCombo: 0,
  bestBlitz: 0,
  bestGauntlet: 0,
  recentQuestions: [],
};

export const DEFAULT_AI_SETTINGS: AISettings = {
  provider: "webllm",
  webllmModel: getStrikeDefaultModelId(),
  openRouterModel: "qwen/qwen3.5-9b",
  autoPreload: true,
  rememberKey: false,
  modelCustomized: false,
};

export function loadProfile(): Profile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    return raw ? { ...DEFAULT_PROFILE, ...JSON.parse(raw) } : DEFAULT_PROFILE;
  } catch {
    return DEFAULT_PROFILE;
  }
}

export function saveProfile(profile: Profile) {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)); } catch { /* storage can be unavailable in private contexts */ }
}

export function loadAISettings(): AISettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_AI_SETTINGS;
    const saved = { ...DEFAULT_AI_SETTINGS, ...JSON.parse(raw) } as AISettings;
    // A saved provider that no longer exists (removed in an earlier release)
    // snaps back to the default.
    if (saved.provider !== "webllm" && saved.provider !== "openrouter" && saved.provider !== "offline") {
      saved.provider = DEFAULT_AI_SETTINGS.provider;
    }
    // A saved model from another platform (e.g. the 4B default persisted by
    // a desktop visit) can exceed the iOS memory ceiling — snap back to the
    // platform default unless the user explicitly customized the model.
    // Retired defaults (Gemma 4 E2B) are NEVER an explicit choice.
    const platformDefault = getStrikeDefaultModelId();
    if (RETIRED_MODEL_IDS.has(saved.webllmModel)) {
      saved.webllmModel = platformDefault;
      saved.modelCustomized = false;
    }
    if (saved.webllmModel !== DEFAULT_AI_SETTINGS.webllmModel && !saved.modelCustomized) {
      saved.webllmModel = platformDefault;
    }
    if (saved.webllmModel === DEFAULT_AI_SETTINGS.webllmModel) {
      saved.webllmModel = platformDefault;
    }
    // HARD iOS ceiling: even an explicitly customized model must not exceed
    // what WKWebView can hold — loading 4B on iOS gets the page jetsam-killed.
    // Keep the SAME allowed set as BrainForge so both modules share one engine
    // without a model swap (see forge/lib/store.ts).
    const IOS_SAFE_MODELS = new Set([
      "Qwen3.5-2B-q4f16_1-MLC",
      "Qwen3.5-0.8B-q4f16_1-MLC",
      "Qwen3-1.7B-q4f16_1-MLC",
      "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
    ]);
    if (isIOSPlatform() && saved.webllmModel && !IOS_SAFE_MODELS.has(saved.webllmModel)) {
      saved.webllmModel = STRIKE_IOS_MODEL_ID;
    }
    return saved;
  } catch {
    return DEFAULT_AI_SETTINGS;
  }
}

export function saveAISettings(settings: AISettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    if (!settings.rememberKey) localStorage.removeItem(KEY_KEY);
  } catch { /* settings simply remain session-only */ }
}

export function loadOpenRouterKey(remember: boolean) {
  try { return (remember ? localStorage : sessionStorage).getItem(KEY_KEY) ?? ""; } catch { return ""; }
}

export function saveOpenRouterKey(key: string, remember: boolean) {
  try {
    localStorage.removeItem(KEY_KEY);
    sessionStorage.removeItem(KEY_KEY);
    if (key) (remember ? localStorage : sessionStorage).setItem(KEY_KEY, key);
  } catch { /* key remains in React state */ }
}

const HISTORY_KEY = "sagestrike.questionHistory.v1";
export const HISTORY_LIMIT = 2;

export function loadQuestionHistory(): QuestionHistoryItem[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.slice(0, HISTORY_LIMIT) : [];
  } catch {
    return [];
  }
}

export function saveQuestionHistory(items: QuestionHistoryItem[]) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, HISTORY_LIMIT))); } catch { /* history is optional */ }
}

/* ── Cross-session question dedup ──
   Persists every generated prompt so a topic never repeats a question it
   has already made, across games and app restarts (all models share one set). */
const PROMPT_DEDUP_KEY = "sagestrike.askedPrompts.v1";
export function loadAskedPrompts(): string[] {
  try {
    const raw = localStorage.getItem(PROMPT_DEDUP_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((p): p is string => typeof p === "string").slice(-50);
  } catch {
    return [];
  }
}

export function recordPrompt(prompt: string): void {
  try {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    const raw = localStorage.getItem(PROMPT_DEDUP_KEY);
    const existing = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(existing)) return;
    if (existing.some((p) => p === trimmed)) return;
    const next = [...existing, trimmed].slice(-50);
    localStorage.setItem(PROMPT_DEDUP_KEY, JSON.stringify(next));
  } catch {
    /* noop — dedup is best-effort */
  }
}

/* ── Cross-session fact memory ──
   Persists the *fact behind each question* (subject + normalized correct
   answer), not its wording, for the subject it was asked under. The model is
   told which facts are spent and validation rejects the same fact reworded. */
const FACT_MEMORY_KEY = "sagestrike.questionFacts.v1";
export const FACT_MEMORY_LIMIT = 200;

/** Delete ALL persisted question memory: history, asked-prompt dedup and
 *  fact memory. Called automatically whenever a new question is delivered to
 *  the player, so the stores never grow beyond the current question. The
 *  caller re-records the fresh question right after, so the history UI and
 *  repeat mode keep working with exactly one entry. */
export function clearQuestionMemory(): void {
  try {
    localStorage.removeItem(HISTORY_KEY);
    localStorage.removeItem(PROMPT_DEDUP_KEY);
    localStorage.removeItem(FACT_MEMORY_KEY);
  } catch { /* best-effort — storage can be unavailable */ }
}

interface QuestionFactRecord {
  subject: string;
  key: string;
  at: number;
}

export function loadSubjectFacts(subject: string): string[] {
  try {
    const raw = localStorage.getItem(FACT_MEMORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalizedSubject = subject.trim().toLocaleLowerCase();
    const records = parsed
      .filter((entry): entry is QuestionFactRecord => !!entry && typeof entry === "object" && typeof (entry as QuestionFactRecord).key === "string" && typeof (entry as QuestionFactRecord).subject === "string")
      .filter((entry) => entry.subject.toLocaleLowerCase() === normalizedSubject && entry.key.trim());
    // Newest first so the freshest facts feed the exclusion prompt first.
    records.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    return records.slice(0, 40).map((record) => record.key);
  } catch {
    return [];
  }
}

export function recordQuestionFact(subject: string, key: string): void {
  try {
    const cleanSubject = subject.trim();
    const cleanKey = key.trim();
    if (!cleanSubject || !cleanKey) return;
    const raw = localStorage.getItem(FACT_MEMORY_KEY);
    const existing: QuestionFactRecord[] = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(existing) || existing.some((entry) => entry?.subject === cleanSubject && entry?.key === cleanKey)) return;
    const next = [{ subject: cleanSubject, key: cleanKey, at: Date.now() }, ...existing].slice(0, FACT_MEMORY_LIMIT);
    localStorage.setItem(FACT_MEMORY_KEY, JSON.stringify(next));
  } catch {
    /* noop — dedup is best-effort */
  }
}
