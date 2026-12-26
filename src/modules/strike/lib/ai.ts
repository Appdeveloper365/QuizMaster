import type { Difficulty, Question } from "../types";
import { fetchInternetResearch, type InternetResearch } from "./internetResearch";
import { createSingleQuestionMessages, parseSingleQuestion, SINGLE_QUESTION_SCHEMA, type QuestionSteer } from "./quizGeneration";
import { isBundledModel } from "@/shared/bundled";
import { buildAppConfigWithPacks, isPackInstalled, ensureModelPack } from "@/shared/backgroundAssets";
import { isIOSPlatform, IOS_SAFE_MODEL_MB, IOS_TRIAL_MODEL_IDS, STRIKE_IOS_MODEL_ID } from "./modelConfig";
import { openRouterChat } from "@/shared/openrouter";
import {
  getSharedEngine,
  getSharedEngineModels,
  isSharedEngineReady,
  releaseSharedEngine,
  reclaimOrphanedEngine,
  ensureSharedModels,
  restoreResidentModel,
  beginSharedRequest,
  endSharedRequest,
  hasActiveSharedRequests,
  noteSharedEngineFailure,
  setSharedEngineBusyFlag,
  isModelBusy,
  SHARED_CHAT_OPTS,
} from "@/shared/webllmEngine";

export const WEBLLM_MODELS = [
  { id: "Qwen3.5-2B-q4f16_1-MLC", name: "Qwen3.5 · 2B", note: "Single on-device model · about 2.2 GB download", badge: "Fast" },
];

// Single on-device model used for all question generation. Qwen3.5-2B is the
// current default at a size that stays practical on-device.
// On iOS it ships as an App Store Background Assets pack that loads from the
// same-origin /_ba-models/ path with no HuggingFace dependency; it runs above
// the historical 1 GB iOS limit as a TestFlight trial (IOS_TRIAL_MODEL_IDS).
export const WEBLLM_FAST_MODEL = isIOSPlatform() ? STRIKE_IOS_MODEL_ID : "Qwen3.5-2B-q4f16_1-MLC";

export const OPENROUTER_MODELS = [
  { id: "qwen/qwen3.5-9b", name: "Qwen3.5 9B", note: "Fast, low-latency helper" },
  { id: "meta-llama/llama-3.1-8b-instruct", name: "Llama 3.1 8B Instruct", note: "General-purpose hints" },
  { id: "qwen/qwen3.5-35b-a3b", name: "Qwen3.5 35B A3B", note: "More capable, uses more credits" },
];

// Engine ownership lives in the shared broker (@/shared/webllmEngine) so
// SageStrike and BrainForge never hold two engines at once.
let loadingModels: string[] = [];
let loadingPromise: Promise<void> | null = null;

/**
 * True when a model load is already running — the shared broker's in-flight
 * load/teardown, a restore, or SageStrike's own loadWebLLM. Mirrors
 * BrainForge's module-level `isModelBusy`: every call site (preload, the
 * generation pipeline, the model button) consults this BEFORE starting a
 * load, so two CreateMLCEngine calls can never race into the GPU process
 * side by side (the double-load crash class on the iPhone 14 Pro Max).
 */
export function isStrikeModelBusy(): boolean {
  return isModelBusy() || loadingPromise !== null;
}

/** True when the shared engine already serves every wanted model. */
export function strikeModelsResident(models: string[]): boolean {
  return isSharedEngineReady(models);
}

/** A stuck on-device completion must never hold the relay pipeline forever.
 *  The fallback pass gets the same budget, so a generation attempt is bounded. */
const WEBLLM_QUESTION_TIMEOUT_MS = 30_000;

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function getErrorMessage(caught: unknown, fallback: string): string {
  if (caught instanceof Error && /dynamically imported module|failed to fetch/i.test(caught.message)) {
    return "The on-device AI library could not load. Reload the page and try again — OpenRouter still works.";
  }
  if (caught instanceof Error && caught.message.trim()) return caught.message;
  if (typeof caught === "string" && caught.trim()) return caught;
  if (caught && typeof caught === "object") {
    const candidate = caught as { message?: unknown; error?: unknown };
    if (typeof candidate.message === "string" && candidate.message.trim()) return candidate.message;
    if (typeof candidate.error === "string" && candidate.error.trim()) return candidate.error;
    if (candidate.error && typeof candidate.error === "object") {
      const nested = (candidate.error as { message?: unknown }).message;
      if (typeof nested === "string" && nested.trim()) return nested;
    }
  }
  return fallback;
}

let probedCacheBackend: "cache" | "indexeddb" | null = null;

// Probe with a real write; fall back to IndexedDB when the Cache API fails
// (some Android WebViews expose `caches` but throw "Unexpected internal
// error" on put). Hugging Face artifacts are CORS-enabled, not opaque, so
// Cache Storage works there — and unlike IndexedDB it has no ~128MB
// per-record limit, which the >190MB params shard requires.
export async function getCacheBackend(): Promise<"cache" | "indexeddb"> {
  if (probedCacheBackend) return probedCacheBackend;
  // iOS: the app origin is capacitor://localhost, and the Cache Storage API
  // rejects non-http(s) request URLs ("request URL is not http/https"), so
  // the https:// probe below would pass but caching real model files
  // (capacitor://localhost/_ba-models/...) would fail. IndexedDB stores
  // NDArrays by key with no URL-scheme constraint, and WKWebView's
  // SQLite-backed IndexedDB has no Chromium-style ~128MB record limit.
  if (isIOSPlatform()) {
    probedCacheBackend = "indexeddb";
    return probedCacheBackend;
  }
  // Default to IndexedDB. The Cache Storage API can appear to work (probe put/
  // delete succeeds) but fail when caching real model binaries — opaque
  // cross-origin responses throw "Unexpected internal error" on cache.add().
  // IndexedDB is the reliable backend WebLLM's appConfig documents for this.
  if (typeof caches === "undefined") {
    probedCacheBackend = "indexeddb";
    return probedCacheBackend;
  }
  try {
    const probe = await caches.open("sagestrike-cache-probe");
    const request = new Request("https://sagestrike.invalid/probe");
    await probe.put(request, new Response("ok"));
    await probe.delete(request);
    // Prefer the Cache API: IndexedDB in Chromium aborts writes of records
    // larger than ~128MB (WebLLM models ship a >190MB params shard, and the
    // aborted transaction never settles, permanently stalling model load).
    // Cache API streams to disk with no per-record limit, and Hugging Face
    // serves CORS-enabled (non-opaque) artifacts, so cache.add/put work.
    // Engine creation falls back to IndexedDB automatically on failure.
    probedCacheBackend = "cache";
  } catch {
    probedCacheBackend = "indexeddb";
  }
  return probedCacheBackend;
}

/** Capability check (sync): does the browser expose the WebGPU API at all?
 *  `navigator.gpu` alone is NOT proof WebGPU works — Safari exposes the API
 *  even when WebGPU is unavailable/disabled. Use probeWebGPUAdapter() for the
 *  real confirmation before any model work. */
export function supportsWebGPU() {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

/**
 * Real adapter probe (BrainForge's design): ask the GPU for an actual
 * adapter once, cache the result. A null/throwing adapter means WebGPU is
 * genuinely unavailable — no point starting a 2.7 GB load that would fail
 * (or worse, tear down a healthy engine chasing a false negative).
 */
let adapterProbe: Promise<boolean> | null = null;
export function probeWebGPUAdapter(): Promise<boolean> {
  if (!adapterProbe) {
    adapterProbe = (async () => {
      try {
        const gpu = (navigator as any).gpu;
        if (!gpu || typeof gpu.requestAdapter !== "function") return false;
        return (await gpu.requestAdapter()) != null;
      } catch {
        return false;
      }
    })();
  }
  return adapterProbe;
}

/**
 * Make sure a WebGPU adapter is actually obtainable before the engine tries
 * to create one. On iOS WKWebView a second engine's requestAdapter() can
 * return null — WebLLM surfaces this as "Unable to find a compatible GPU" —
 * while another module's engine (BrainForge) still holds the device, or
 * transiently under memory pressure after a big Background Assets download.
 * Probe with retries; if the adapter stays null, release any resident
 * engine from other modules and probe again. Throws a friendly error only
 * when the GPU is still unreachable afterwards.
 */
async function ensureGPUAvailable(onProgress?: (progress: number, text: string) => void): Promise<void> {
  const gpu = (navigator as any).gpu;
  if (!gpu) return; // supportsWebGPU() already gates the callers

  // A resident engine that answers resetChat() IS living proof the WebGPU
  // device works — skip the raw requestAdapter() probe entirely. On iOS
  // WKWebView a second requestAdapter() can return null while the shared
  // engine holds the device, which made SageStrike tear down a perfectly
  // healthy engine (e.g. the one BrainForge loaded) and then report
  // "WebGPU unavailable" even though the GPU was fine.
  const resident = getSharedEngine();
  if (resident) {
    if (hasActiveSharedRequests()) return; // a live generation proves the GPU works
    try {
      await Promise.race([
        (resident as any).resetChat(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("health probe timeout")), 6000)),
      ]);
      return;
    } catch {
      // The engine looks wedged. Do NOT destroy it here: the load path
      // (ensureSharedModels) tries an in-place reload first and only releases
      // if that also fails. Releasing up-front tore down engines that were
      // merely busy, and left the GPU probe failing behind them.
      return;
    }
  }

  const probe = () => gpu.requestAdapter().then((a: unknown) => a != null);
  if (await probe().catch(() => false)) return;
  onProgress?.(0, "GPU is busy — freeing it from other AI modules…");
  // One shared engine for the whole app: releasing it frees the GPU device
  // for whoever asks next (weights stay cached, reload is instant). Also
  // retry any teardown that failed earlier — a lingering engine holds the
  // adapter even though the app believes nothing is loaded.
  await reclaimOrphanedEngine();
  await releaseSharedEngine();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (await probe().catch(() => false)) return;
  }
  // Last resort: a real adapter probe (BrainForge's design). A single null
  // requestAdapter() can be transient under memory pressure after a big
  // Background Assets download — but if a fresh probe succeeds, the GPU is
  // fine and the earlier failures were stale state, so load anyway instead
  // of tearing everything down and reporting "WebGPU unavailable".
  adapterProbe = null;
  if (await probeWebGPUAdapter()) return;
  throw new Error(
    "WebGPU is unavailable right now — the system may have reclaimed the GPU after switching modules. " +
    "Tap Restart AI engine (or reopen the app) to restore it; cloud providers work meanwhile."
  );
}

/** Release the resident engine's GPU memory (used when the app closes so the
 *  session-scoped model-cache cleanup can free everything). */
export async function unloadWebLLMEngine(): Promise<void> {
  await releaseSharedEngine();
}

export function webLLMReady(models: string[]) {
  return isSharedEngineReady(models);
}

/**
 * iOS model-preparation stage for the shared broker: make sure every wanted
 * model's Background Assets pack is installed before the engine loads it.
 * Runs INSIDE ensureSharedModels' in-flight promise, so a concurrent loader
 * (the other module's restore/precache, a second preload) sees the broker as
 * busy and waits instead of starting its own pack download + engine next to
 * this one. Downloads themselves are deduped app-wide by ensureModelPack().
 */
async function prepareModelPacks(models: string[]): Promise<void> {
  if (!isIOSPlatform()) return;
  for (const model of models) {
    // NOTE: bundled-in-manifest models DO need the pack download on iOS —
    // the iOS bundle strips the weights (only Android ships them inline).
    // Skipping the download here left the engine pointing at /models/<id>/,
    // which 404s on iOS ("load failed").
    if (await isPackInstalled(model).catch(() => false)) continue;
    try {
      await ensureModelPack(model);
    } catch (caught) {
      // Surface the underlying AssetPackManager error — a generic message
      // hides whether Apple's CDN rejected the pack, the network failed,
      // or the pack is not attached to the app version in App Store Connect.
      const detail = getErrorMessage(caught, "unknown error");
      throw new Error(
        `The ${model} model pack could not be downloaded (${detail}). ` +
        `It is delivered via Apple Background Assets (iOS 26+). Check your connection, ` +
        `or use a cloud provider instead.`
      );
    }
  }
}

/**
 * Restore the resident model after a page reload or app restart: loads the
 * model set remembered by the last successful load (persisted by the shared
 * broker) using SageStrike's engine factory. Best-effort — returns null when
 * nothing was persisted or the load failed; the caller's normal load path
 * reports any real error.
 */
export async function restoreResidentWebLLM(onProgress: (progress: number, text: string) => void = () => undefined) {
  if (!supportsWebGPU()) return null;
  const { prebuiltAppConfig } = await import("@mlc-ai/web-llm");
  const cacheBackend = await getCacheBackend();
  return restoreResidentModel(async (ids) => {
    // Same factory as createEngineWithBackend, minus the oversize check:
    // the resident set was already validated when it was first loaded.
    const { CreateMLCEngine, deleteModelAllInfoInCache } = await import("@mlc-ai/web-llm");
    const appConfig = { ...(await buildAppConfigWithPacks(prebuiltAppConfig)), cacheBackend };
    const engine = await CreateMLCEngine(
      ids,
      {
        appConfig,
        initProgressCallback: (report) => onProgress(report.progress, report.text),
      },
      ids.map(() => MOBILE_CHAT_OPTS),
    );
    // iOS: drop WebLLM's duplicate cache copy for models served from an
    // installed Background Assets pack (same sweep createEngineWithBackend
    // runs) — without it the restore path was the ONE Strike create path
    // that left gigabytes of duplicate weights in the WebView's IndexedDB.
    if (isIOSPlatform()) {
      for (const id of ids) {
        if (await isPackInstalled(id).catch(() => false)) {
          await deleteModelAllInfoInCache(id, appConfig).catch(() => undefined);
        }
      }
    }
    return engine;
  }, prepareModelPacks);
}

/** Models currently resident in the engine (the pipeline rotates through these). */
export function loadedWebLLMModels(): string[] {
  return getSharedEngineModels();
}

let activeWebLLMRequests = 0;

/**
 * Cap the KV cache WebLLM allocates at engine load. By default WebLLM sizes
 * the paged KV cache to the model's FULL context window (Qwen3-1.7B's config
 * asks for 40K tokens ≈ 4.6 GB of GPU memory), which makes WebKit's GPU
 * process die mid-load on iOS — the app then drops back to the home screen
 * right after the model finishes downloading. Even an 8K cap (~918 MB KV on
 * top of ~1.8 GB of weights) still exceeded the iPhone's WebKit memory
 * ceiling. 4K tokens keeps the cache at ~460 MB — our biggest on-device
 * prompt (research + instructions + previous questions) is ~2.7K tokens, so
 * real requests still fit; an over-long prompt throws a catchable error
 * instead of crashing the GPU.
 */
/** Mobile-safe chat defaults (4K context cap) — the broker's shared copy so
 *  both modules configure the engine identically. */
export const MOBILE_CHAT_OPTS = SHARED_CHAT_OPTS;

/** True while any WebLLM completion (question or hint) is running. */
export function webLLMBusy(): boolean {
  return activeWebLLMRequests > 0;
}

export async function isWebLLMCached(model: string) {
  // Shipped in the app bundle — no runtime download, always "cached".
  if (await isBundledModel(model)) return true;
  // Installed Apple Background Assets pack — served locally, no HuggingFace.
  if (await isPackInstalled(model)) return true;
  if (!supportsWebGPU()) return false;
  const { hasModelInCache, prebuiltAppConfig } = await import("@mlc-ai/web-llm");
  const backend = await getCacheBackend();
  try {
    return await hasModelInCache(model, { ...prebuiltAppConfig, cacheBackend: backend });
  } catch {
    if (backend === "cache") {
      probedCacheBackend = "indexeddb";
      return hasModelInCache(model, { ...prebuiltAppConfig, cacheBackend: "indexeddb" });
    }
    return false;
  }
}

function sameSet(a: string[], b: string[]) {
  return a.length === b.length && a.every((model) => b.includes(model));
}

// Loads one or more models into the SHARED engine. When a different model is
// already resident the broker reload()s in place — never a second engine.
/** Try creating/loading the engine with a given cache backend. */
async function createEngineWithBackend(
  wanted: string[],
  prebuiltAppConfig: any,
  cacheBackend: "cache" | "indexeddb",
  onProgress: (progress: number, text: string) => void,
): Promise<void> {
  const { CreateMLCEngine } = await import("@mlc-ai/web-llm");
  // iOS: refuse oversize on-device models before the engine can OOM-kill the
  // whole page (the app would just reload to Home). Only small builds
  // (≤ ~1 GB) fit under the WKWebView memory ceiling — except the explicit
  // iOS trial models (IOS_TRIAL_MODEL_IDS) being validated on TestFlight.
  if (isIOSPlatform()) {
    const oversize = wanted.find((id) => !IOS_TRIAL_MODEL_IDS.has(id) && !/0\.5B|0\.6B|0\.8B|-1B|1\.7B/i.test(id));
    if (oversize) {
      throw new Error(
        `${oversize} is too large for iOS (limit ${IOS_SAFE_MODEL_MB} MB) — the system would kill the page. ` +
        `Use a smaller model or a cloud provider.`
      );
    }
  }
  // Bundled models resolve to local /models/ paths; installed Background
  // Assets packs resolve to same-origin /_ba-models/ paths (no HuggingFace
  // dependency; WebLLM rejects non-http(s) custom schemes).
  // everything else keeps the stock HuggingFace flow.
  const appConfig = { ...(await buildAppConfigWithPacks(prebuiltAppConfig)), cacheBackend };
  await ensureSharedModels(wanted, {
    create: async (ids) =>
      CreateMLCEngine(
        ids,
        {
          appConfig,
          initProgressCallback: (report) => onProgress(report.progress, report.text),
        },
        ids.map(() => MOBILE_CHAT_OPTS),
      ),
    // iOS pack download runs INSIDE the broker's in-flight promise: a
    // concurrent loader (the other module's restore/precache) sees the broker
    // as busy and waits instead of racing a second download + engine.
    prepare: prepareModelPacks,
  });
  // iOS: WebLLM caches every file it fetches — including weights served from
  // an installed Background Assets pack — duplicating gigabytes inside the
  // WebView's IndexedDB (Settings → Documents & Data). The pack is already
  // on disk and loads from /_ba-models/ in seconds, so drop the duplicate
  // cache copy right after load. The engine keeps the weights in GPU memory;
  // the cache is only consulted on the NEXT load, which re-reads the pack.
  if (isIOSPlatform()) {
    const { deleteModelAllInfoInCache } = await import("@mlc-ai/web-llm");
    for (const id of wanted) {
      if (await isPackInstalled(id).catch(() => false)) {
        await deleteModelAllInfoInCache(id, appConfig).catch(() => undefined);
      }
    }
  }
  onProgress(1, "Ready · model artifacts are stored in WebLLM's persistent cache");
}

export async function loadWebLLM(models: string | string[], onProgress: (progress: number, text: string) => void) {
  const wanted = Array.isArray(models) ? [...new Set(models)] : [models];
  if (!supportsWebGPU()) throw new Error("WebGPU is unavailable on this device or browser. Use OpenRouter, or the offline hint bank instead.");
  // Already resident with the wanted models? Done — no pack check, no GPU
  // probe, no reload. Checking this FIRST keeps module switches instant and
  // avoids depending on the native Background Assets bridge on the happy path.
  if (webLLMReady(wanted)) {
    onProgress(1, "Model is already loaded and ready");
    return;
  }
  // ADOPTION (BrainForge's design): the shared engine may already serve a
  // model SageStrike can generate with — e.g. BrainForge loaded it, or the
  // same model came back from the parked engine. Adopt it instead of
  // reloading in place: an in-place reload churns the full weight set
  // through the GPU process, which is exactly the class of iOS crash the
  // keep-resident broker was built to avoid.
  const resident = getSharedEngineModels();
  if (resident.length > 0 && resident.every((id) => WEBLLM_MODELS.some((m) => m.id === id))) {
    onProgress(1, "Model is already loaded and ready");
    return;
  }
  // A load is already running somewhere (this module, the broker, or a
  // restore)? Wait for it and re-check instead of racing a second engine.
  if (isStrikeModelBusy() && !webLLMReady(wanted)) {
    onProgress(0, "Model is already loading — waiting for it…");
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (webLLMReady(wanted)) {
      onProgress(1, "Model is already loaded and ready");
      return;
    }
  }
  // iOS: make sure the model's Background Assets pack is installed before the
  // engine tries to load it. When the pack is present the engine reads weights
  // from the same-origin /_ba-models/ path (via buildAppConfigWithPacks) —
  // no HuggingFace fetch at all, so the model works even if HuggingFace
  // changes or disappears. The download itself runs inside the broker's
  // prepare stage (so concurrent loaders wait instead of racing a second
  // download + engine); this pre-stage only reports progress to the UI.
  if (isIOSPlatform()) {
    for (const model of wanted) {
      if (!(await isPackInstalled(model).catch(() => false))) {
        onProgress(0, `Preparing ${model} via Apple Background Assets…`);
      }
    }
  }
  if (webLLMReady(wanted)) {
    onProgress(1, "Model is already loaded and ready");
    return;
  }
  if (loadingPromise) {
    if (sameSet(loadingModels, wanted)) {
      await loadingPromise;
      onProgress(1, "Ready · model artifacts are stored in WebLLM's persistent cache");
      return;
    }
    await loadingPromise.catch(() => undefined);
  }
  // Re-check after waiting: the load we just waited for (or the adoption
  // above) may have made the wanted models resident.
  if (webLLMReady(wanted)) {
    onProgress(1, "Model is already loaded and ready");
    return;
  }
  loadingModels = wanted;
  setSharedEngineBusyFlag(true);
  loadingPromise = (async () => {
    const { prebuiltAppConfig } = await import("@mlc-ai/web-llm");
    const cacheBackend = await getCacheBackend();
    onProgress(0, "Preparing WebGPU and checking the persistent model cache…");
    await ensureGPUAvailable(onProgress);
    try {
      await createEngineWithBackend(wanted, prebuiltAppConfig, cacheBackend, onProgress);
      return;
    } catch (error) {
      // WebLLM's detectGPUDevice() can still hit a null adapter (race with
      // the probe, or another module grabbing the device in between). Free
      // other modules' engines and retry the whole engine creation once.
      if (/compatible GPU/i.test(String(error))) {
        onProgress(0, "GPU was busy — releasing it and retrying…");
        await releaseSharedEngine();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          await createEngineWithBackend(wanted, prebuiltAppConfig, cacheBackend, onProgress);
          return;
        } catch (retryError) {
          await releaseSharedEngine();
          throw retryError;
        }
      }
      // The Cache Storage API can fail on real model binaries even when a probe
      // passes — including non-http(s) origin errors ("request URL is not
      // http/https") when model URLs are served from capacitor://. Retry once
      // with IndexedDB, the documented reliable backend.
      if (cacheBackend === "cache" && /cache|http\/https/i.test(String(error))) {
        onProgress(0, "Cache backend failed · retrying with IndexedDB…");
        try {
          await createEngineWithBackend(wanted, prebuiltAppConfig, "indexeddb", onProgress);
          return;
        } catch (retryError) {
          await releaseSharedEngine();
          throw retryError;
        }
      }
      await releaseSharedEngine();
      throw error;
    }
  })();
  try {
    await loadingPromise;
  } catch (error) {
    noteSharedEngineFailure(error);
    await releaseSharedEngine();
    throw error;
  } finally {
    loadingPromise = null;
    loadingModels = [];
    setSharedEngineBusyFlag(false);
  }
}

// Best-effort loader for the background question pipeline: grows the engine's
// model set. On any failure the previously loaded set is
// restored, so the app never ends up without a usable model.
export async function ensurePipelineModels(wanted: string[]): Promise<string[]> {
  if (!supportsWebGPU()) return loadedWebLLMModels();
  const uniqueWanted = [...new Set(wanted)];
  if (webLLMReady(uniqueWanted)) return loadedWebLLMModels().filter((model) => uniqueWanted.includes(model));
  const previous = loadedWebLLMModels();
  try {
    await loadWebLLM(uniqueWanted, () => undefined);
    return loadedWebLLMModels();
  } catch {
    if (previous.length > 0 && !webLLMReady(previous)) {
      try { await loadWebLLM(previous, () => undefined); } catch { /* engine stays empty; the user flow will reload it */ }
    }
    return loadedWebLLMModels();
  }
}

function hintMessages(question: Question) {
  const answers = question.options.map((option, index) => `${String.fromCharCode(65 + index)}. ${option}`).join("\n");
  return {
    system: "You are a concise quiz coach. Give one useful conceptual nudge in at most 35 words. Never state the correct answer, its letter, or eliminate specific answer choices. No preamble and no markdown.",
    user: `Category: ${question.subject ?? question.category}\nQuestion: ${question.prompt}\nChoices:\n${answers}\nGive a hint without revealing the answer.`,
  };
}

function cleanResponse(value: unknown): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (value && typeof value === "object") {
    const candidate = value as { message?: { content?: unknown }; content?: unknown; text?: unknown };
    const content = candidate.message?.content ?? candidate.content ?? candidate.text;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) text = content.map((part) => typeof part === "string" ? part : (part as { text?: string })?.text ?? "").join("");
  }
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").replace(/^hint\s*:\s*/i, "").trim();
}

function validateHint(text: string, question: Question) {
  const normalized = text.toLocaleLowerCase();
  const solution = question.options[question.answer].toLocaleLowerCase();
  const namesLetter = /\b(?:answer|option|choice)\s*(?:is|:)?\s*[A-D]\b/.test(text) || /^\s*[A-D][).:]\s*/.test(text);
  if ((solution.length > 2 && normalized.includes(solution)) || namesLetter) {
    throw new Error("The model ignored hint safety and tried to reveal the answer. Retry or use the authored offline hint.");
  }
  return text;
}

export async function askOpenRouter(key: string, model: string, question: Question, testOnly = false) {
  if (!key.trim()) throw new Error("Add your OpenRouter API key first. It is sent only to OpenRouter.");
  const hint = hintMessages(question);
  const messages = testOnly
    ? [{ role: "user" as const, content: "Reply with exactly READY." }]
    : [hint.system ? { role: "system" as const, content: hint.system } : { role: "system" as const, content: "" }, { role: "user" as const, content: hint.user }];
  const raw = await openRouterChat(key, model, messages, { maxTokens: testOnly ? 12 : 140, temperature: 0.35, xTitle: "SageStrike Quiz Arena" });
  const text = cleanResponse(raw);
  if (!text) throw new Error("OpenRouter returned an empty response. Try another model.");
  return testOnly ? text : validateHint(text, question);
}

export async function askWebLLM(model: string, question: Question) {
  const eng = getSharedEngine();
  if (!eng || !isSharedEngineReady([model])) throw new Error("The local helper is not loaded yet.");
  activeWebLLMRequests += 1;
  beginSharedRequest();
  try {
    const messages = hintMessages(question);
    const response = await eng.chat.completions.create({
      model,
      messages: [{ role: "system", content: messages.system }, { role: "user", content: messages.user }],
      temperature: 0.35,
      max_tokens: 140,
      extra_body: { enable_thinking: false },
    });
    const text = cleanResponse(response.choices[0]?.message);
    if (!text) throw new Error("The local model returned an empty hint. Please try again.");
    return validateHint(text, question);
  } finally {
    activeWebLLMRequests -= 1;
    endSharedRequest();
  }
}

async function webLLMQuestionOnce(
  model: string,
  subject: string,
  difficulty: Difficulty,
  research: InternetResearch,
  excludePrompts: string[],
  facetIndex: number,
  reinforceTopic: boolean,
  steer: QuestionSteer = {}
): Promise<Question> {
  const eng = getSharedEngine();
  if (!eng || !isSharedEngineReady([model])) throw new Error(`The ${model} model is not loaded yet.`);
  activeWebLLMRequests += 1;
  beginSharedRequest();
  try {
    const messages = createSingleQuestionMessages(subject, difficulty, research, excludePrompts, facetIndex, reinforceTopic, steer);
    const requestBase = {
      model,
      messages: [{ role: "system" as const, content: messages.system }, { role: "user" as const, content: messages.user }],
      // The fast companion model gets a slightly higher temperature for speed;
      // the strong model stays conservative for accuracy.
      temperature: model === WEBLLM_FAST_MODEL ? 0.35 : 0.2,
      top_p: 0.9,
      // One 4-option question with a hint and a short explanation fits well
      // under 280 tokens; the old 520 budget just let the model ramble after
      // the JSON object was already complete.
      max_tokens: 280,
      // The JSON object is complete at its closing brace: stop as soon as the
      // model finishes it (plus any markdown fence) instead of decoding filler.
      stop: ["}\n", "```"],
      extra_body: { enable_thinking: false },
    };

    let response;
    try {
      response = await withTimeout(eng.chat.completions.create({
        ...requestBase,
        response_format: { type: "json_object", schema: SINGLE_QUESTION_SCHEMA },
      }), WEBLLM_QUESTION_TIMEOUT_MS, "Question generation");
    } catch (caught) {
      // A timed-out completion keeps running inside the engine and holds the
      // per-model request lock, so every later request queues behind the
      // zombie generation — observed in testing as latency climbing from 25s
      // to 325s across a session. Interrupt the engine on timeout so the
      // retry (and everything after it) starts from a clean request queue.
      if (/timed out/i.test(String(caught instanceof Error ? caught.message : caught))) {
        try { await eng.interruptGenerate(); } catch { /* engine may already be idle */ }
      }
      response = await withTimeout(eng.chat.completions.create({
        ...requestBase,
        response_format: { type: "json_object" },
      }), WEBLLM_QUESTION_TIMEOUT_MS, "Question generation");
    }

    const text = cleanResponse(response.choices[0]?.message);
    if (!text) throw new Error(`The ${model} model returned an empty question.`);
    return parseSingleQuestion(text, subject, difficulty, research, excludePrompts, steer.avoidFactKeys ?? []);
  } finally {
    activeWebLLMRequests -= 1;
    endSharedRequest();
  }
}

export async function generateOneWithWebLLM(
  model: string,
  subject: string,
  difficulty: Difficulty,
  research: InternetResearch,
  excludePrompts: string[],
  facetIndex: number,
  reinforceTopic = false,
  steer: QuestionSteer = {}
) {
  return webLLMQuestionOnce(model, subject, difficulty, research, excludePrompts, facetIndex, reinforceTopic, steer);
}

// Single-model mode: one resident Qwen3.5-2B model handles question generation.
export async function generateOneWithOpenRouter(
  key: string,
  model: string,
  subject: string,
  difficulty: Difficulty,
  research: InternetResearch | null,
  excludePrompts: string[],
  facetIndex: number,
  reinforceTopic = false,
  steer: QuestionSteer = {}
) {
  if (!key.trim()) throw new Error("Add your OpenRouter API key before generating a question.");
  const messages = createSingleQuestionMessages(subject, difficulty, research ?? await fetchInternetResearch(subject), excludePrompts, facetIndex, reinforceTopic, steer);
  const raw = await openRouterChat(key, model, [
    { role: "system", content: messages.system },
    { role: "user", content: messages.user },
  ], { maxTokens: 700, temperature: 0.3, xTitle: "SageStrike Question Forge" });
  const text = cleanResponse(raw);
  if (!text) throw new Error("OpenRouter returned an empty response. Please retry.");
  return parseSingleQuestion(text, subject, difficulty, research, excludePrompts, steer.avoidFactKeys ?? []);
}
