/* On-device embedding service — the semantic assistant behind the Qwen models.
 *
 * A small embedding model (snowflake-arctic-embed-s, ~40 MB) runs alongside
 * the resident Qwen generation model and does the semantic work a chat model
 * cannot do reliably on-device:
 *
 *   • Semantic dedup — cosine similarity between question prompts catches
 *     paraphrase-level repeats ("which gas do plants release" vs "which gas
 *     is released by plants") that lexical Jaccard/containment checks miss.
 *   • Passage ranking — scores researched passages against the subject so the
 *     question pipeline can focus the model on the most relevant source.
 *   • Source selection — picks the best article for each BrainForge question.
 *
 * Design rules:
 *   • Everything is best-effort: if WebGPU or the embedding model is
 *     unavailable, every helper degrades to a no-op and the lexical checks
 *     remain the source of truth. Generation never blocks on embeddings.
 *   • Embeddings are cached per text (session-scoped) so repeated dedup
 *     checks cost one embedding per unique string.
 *   • The embedding model is loaded LAZILY and only when first needed, so
 *     devices that never trigger a semantic check never pay its cost.
 */

/** Small, fast, WebLLM-prebuilt embedding model (~40 MB, q0f32). */
export const EMBEDDING_MODEL = "snowflake-arctic-embed-s-q0f32-MLC-b4";

/** Cosine similarity above this counts as "the same question reworded". */
export const SEMANTIC_DUPLICATE_THRESHOLD = 0.92;

type EngineLike = {
  embeddings: {
    create: (params: { model: string; input: string | string[] }) => Promise<{ data: Array<{ embedding: number[] }> }>;
  };
};

let engine: EngineLike | null = null;
let loadPromise: Promise<EngineLike | null> | null = null;

/** Text → vector cache (session-scoped; weights themselves are cleaned up
 *  with the rest of the WebLLM caches when the app closes). */
const vectorCache = new Map<string, number[]>();
const VECTOR_CACHE_LIMIT = 500;

/** True on iOS/iPadOS, where a second WebGPU engine is too risky. */
function isIOSLike(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && "ontouchend" in document);
}

/** Create (or reuse) the embedding engine. Returns null when unavailable. */
async function getEmbeddingEngine(): Promise<EngineLike | null> {
  if (engine) return engine;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      // On iOS a second WebGPU engine (even this ~40 MB one) competes with
      // the resident Qwen model for the same GPU-process memory and was part
      // of the "blacks out after model download" crash. Semantic checks are
      // best-effort, so skip them entirely on iOS and let the lexical checks
      // stay in charge.
      if (isIOSLike()) return null;
      if (typeof navigator === "undefined" || !("gpu" in navigator)) return null;
      const { CreateMLCEngine, prebuiltAppConfig } = await import("@mlc-ai/web-llm");
      const { buildAppConfig } = await import("@/shared/bundled");
      const appConfig = { ...(await buildAppConfig(prebuiltAppConfig)), cacheBackend: "indexeddb" };
      engine = (await CreateMLCEngine([EMBEDDING_MODEL], { appConfig })) as unknown as EngineLike;
      return engine;
  } catch {
        return null;
      } finally {
    loadPromise = null;
  }
  })();
  return loadPromise;
}

/** True once the embedding model is resident (used for status display). */
export function embeddingReady(): boolean {
  return engine !== null;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function cacheVector(text: string, vector: number[]): void {
  if (vectorCache.size >= VECTOR_CACHE_LIMIT) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(text, vector);
}

/**
 * Embed one or more texts. Returns vectors in input order, or null when the
 * embedding model is unavailable (callers must treat null as "skip semantic
 * checks"). Never throws.
 */
export async function embedTexts(texts: string[]): Promise<number[][] | null> {
  const trimmed = texts.map((t) => t.trim()).filter(Boolean);
  const unique = [...new Set(trimmed)];
  if (!unique.length) return [];
  const missing = unique.filter((t) => !vectorCache.has(t));
  if (missing.length) {
    const eng = await getEmbeddingEngine();
    if (!eng) return null;
    try {
      const response = await eng.embeddings.create({ model: EMBEDDING_MODEL, input: missing });
      const vectors = response.data.map((entry) => entry.embedding);
      missing.forEach((text, index) => cacheVector(text, vectors[index]));
    } catch {
      return null;
    }
  }
  // Return one vector per INPUT text (dedup only saves embedding work, it must
  // not change the output shape — callers rely on positional alignment).
  return trimmed.map((t) => vectorCache.get(t)!);
}

/** Embed a single text. Returns null when unavailable. Never throws. */
export async function embedText(text: string): Promise<number[] | null> {
  const vectors = await embedTexts([text]);
  return vectors?.[0] ?? null;
}

/**
 * Semantic duplicate check: is `candidate` a rewording of anything in
 * `existing`? Returns the matched existing text, or null. When embeddings are
 * unavailable this returns null (lexical checks stay in charge) — callers
 * must not treat null as "not a duplicate" for safety-critical flows without
 * also running their lexical checks.
 */
export async function findSemanticDuplicate(candidate: string, existing: string[]): Promise<string | null> {
  if (!candidate.trim() || existing.length === 0) return null;
  const vectors = await embedTexts([candidate, ...existing]);
  if (!vectors) return null;
  const [candidateVector, ...existingVectors] = vectors;
  let bestText: string | null = null;
  let bestScore = -1;
  existing.forEach((text, index) => {
    const score = cosine(candidateVector, existingVectors[index]);
    if (score >= SEMANTIC_DUPLICATE_THRESHOLD && score > bestScore) {
      bestText = text;
      bestScore = score;
    }
  });
  return bestText;
}

/** Kick off the lazy embedding-model load without awaiting it. */
export function warmEmbeddings(): void {
  void getEmbeddingEngine();
}

/**
 * Best-effort duplicate check that never waits for the embedding model: while
 * it is not resident yet this returns null immediately and warms it in the
 * background, so a first question is never delayed by the ~40 MB model load.
 * Once warm it behaves exactly like findSemanticDuplicate.
 */
export function findSemanticDuplicateNonBlocking(candidate: string, existing: string[]): Promise<string | null> {
  if (!embeddingReady()) {
    warmEmbeddings();
    return Promise.resolve(null);
  }
  return findSemanticDuplicate(candidate, existing);
}

/**
 * Rank items by semantic similarity to a query. Returns indices sorted
 * best-first, or null when embeddings are unavailable.
 */
export async function rankBySimilarity(query: string, items: string[]): Promise<number[] | null> {
  if (!items.length) return [];
  const vectors = await embedTexts([query, ...items]);
  if (!vectors) return null;
  const [queryVector, ...itemVectors] = vectors;
  return itemVectors
    .map((vector, index) => ({ index, score: cosine(queryVector, vector) }))
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.index);
}

/** Drop cached vectors (e.g. when starting a fresh subject). */
export function clearEmbeddingCache(): void {
  vectorCache.clear();
}