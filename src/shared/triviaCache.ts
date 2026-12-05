/* Trivia cache deleter — powers the app-level "Delete Cache" button.
 *
 * Clears every store of generated trivia data (NOT model weights):
 *   • SageStrike cross-session question dedup (asked prompts)
 *   • SageStrike cross-session fact memory (spent facts per subject)
 *   • SageStrike recent question history
 *   • BrainForge researched-knowledge cache (localStorage + memory)
 *   • In-memory research results, embedding vectors, and derived caches
 *
 * The WebLLM model weights are deliberately left alone — they are a
 * separate concern handled by the session-scoped model-cache cleanup in
 * @/shared/modelCache (deleted automatically when the app closes).
 */

import { clearKnowledgeCache } from "@/modules/forge/lib/knowledge";
import { clearResearchCache } from "@/modules/strike/lib/internetResearch";
import { clearEmbeddingCache } from "@/shared/embeddings";

/** localStorage keys holding generated trivia data. */
const TRIVIA_CACHE_KEYS = [
  "sagestrike.askedPrompts.v1", // prompts already asked (dedup)
  "sagestrike.questionFacts.v1", // fact memory per subject
  "sagestrike.questionHistory.v1", // recent question history
  "bf_knowledge_v2", // BrainForge researched topics
] as const;

export interface TriviaCacheReport {
  /** Approximate bytes freed from localStorage (string length as proxy). */
  bytesFreed: number;
  /** How many of the known trivia cache keys actually held data. */
  keysRemoved: number;
}

/** Delete all persisted trivia caches and reset in-memory trivia caches.
 *  Never throws — every storage access is guarded. */
export function deleteTriviaCache(): TriviaCacheReport {
  let bytesFreed = 0;
  let keysRemoved = 0;
  try {
    for (const key of TRIVIA_CACHE_KEYS) {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        bytesFreed += raw.length * 2; // UTF-16 code units ≈ bytes for JSON text
        keysRemoved += 1;
      }
      localStorage.removeItem(key);
    }
  } catch {
    /* storage can be unavailable in private contexts — keep going */
  }

  // In-memory caches (safe to reset; they simply refill on next use).
  try {
    clearKnowledgeCache();
  } catch { /* noop */ }
  try {
    clearResearchCache();
  } catch { /* noop */ }
  try {
    clearEmbeddingCache();
  } catch { /* noop */ }

  return { bytesFreed, keysRemoved };
}

/** Human-readable size for the report (e.g. "12.4 KB"). */
export function formatCacheSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}