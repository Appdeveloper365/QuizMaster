/**
 * Shared on-device WebLLM engine broker.
 *
 * SageStrike and BrainForge used to each own a separate MLCEngine. On iOS
 * that meant two sets of model weights + KV cache resident in the GPU
 * process at the same time, which intermittently killed the WebGPU adapter
 * ("WebGPU unavailable") or crashed the app right after the model finished
 * downloading. Both modules now go through this single broker so exactly one
 * engine exists for the whole app, and switching modules reuses the same
 * resident engine instead of building (or reloading) a second one.
 */

export type SharedEngine = import("@mlc-ai/web-llm").MLCEngine;

/** Mobile-safe chat defaults shared by both modules (4K context cap). */
export const SHARED_CHAT_OPTS = { context_window_size: 4096, sliding_window_size: -1 };

/** True on iOS/iPadOS (local mirror — shared/ must not import module code). */
function isIOSPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) &&
      typeof navigator.maxTouchPoints === "number" &&
      navigator.maxTouchPoints > 1)
  );
}

/**
 * The model set the engine should keep resident for the whole app lifetime.
 *
 * iOS WKWebView enforces a hard per-process memory ceiling and silently kills
 * the WebContent/GPU process that exceeds it. Every unload/reload cycle churns
 * the full weight set through the GPU, and that churn is what killed the app
 * after backgrounding or module switches. Instead of tearing the engine down,
 * the broker now keeps the model RESIDENT: the wanted set is remembered here,
 * foreground returns revalidate the same engine, and a failed teardown is
 * retried on the next load instead of being left to leak.
 */
let residentTarget: string[] = [];

/** Persist the resident target so a page reload restores the same model
 *  without user interaction (the model stays "loaded permanently"). */
const RESIDENT_KEY = "qm_resident_model_v1";

function persistResidentTarget(ids: string[]): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (ids.length > 0) localStorage.setItem(RESIDENT_KEY, JSON.stringify(ids));
    else localStorage.removeItem(RESIDENT_KEY);
  } catch {
    /* private contexts — persistence is best-effort */
  }
}

/** Read the persisted resident target (empty when nothing was saved). */
export function readPersistedResidentModels(): string[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const raw = localStorage.getItem(RESIDENT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  } catch {
    return [];
  }
}

/**
 * Retire the previous default model (Gemma 4 E2B): the broker's persisted
 * resident target would otherwise restore it after a page reload and the
 * forge's bf_precache_v1 record would queue its Background Assets pack for
 * re-download — the old model "coming back" next to Qwen3.5-2B. Called once
 * per launch (both modules route through here); drops any persisted target
 * that offers ONLY retired models.
 */
const RETIRED_MODEL_IDS = new Set([
  "gemma-4-E2B-it-q4f16_1-MLC",
  "Qwen3.5-2B-q4f16_1-MLC",
  // Heavier q4f32 build of the current model — superseded by q4f16.
  "Llama-3.2-3B-Instruct-q4f32_1-MLC",
]);
let retiredSwept = false;
/** Test helper: allow another sweep in the same process. */
export function clearSweepFlagForTest(): void {
  retiredSwept = false;
}
export function sweepRetiredResidentModels(): void {
  if (retiredSwept) return;
  retiredSwept = true;
  // Sweep the PERSISTED target (what a page reload would restore) — not the
  // in-memory one: a retired model can legitimately be resident RIGHT NOW
  // (loaded this session); it just must not be re-restored after a reload.
  if (readPersistedResidentModels().some((id) => RETIRED_MODEL_IDS.has(id))) {
    const kept = readPersistedResidentModels().filter((id) => !RETIRED_MODEL_IDS.has(id));
    persistResidentTarget(kept);
    // Keep the in-memory target consistent unless a live engine still needs it.
    if (residentTarget.every((id) => RETIRED_MODEL_IDS.has(id))) {
      residentTarget = kept;
    }
  }
}

/** Forget the resident target (test/teardown helper). */
export function clearResidentTargetModels(): void {
  residentTarget = [];
  persistResidentTarget([]);
}

let engine: SharedEngine | null = null;
let engineModels: string[] = [];
let loading: Promise<SharedEngine | null> | null = null;
let activeRequests = 0;
/** Set when a GPU-related failure suggests the WebGPU process itself died:
 *  requestAdapter() then returns null until the page reloads, so the UI must
 *  offer a restart instead of pretending another load attempt can succeed. */
let engineBroken = false;
/** An engine whose unload() failed: its weights may still occupy the GPU
 *  process even though the broker no longer references it. Kept so the next
 *  load can retry the teardown instead of leaking the weights (the app would
 *  show "not loaded" while the GPU still felt the model, and a new engine
 *  could not obtain an adapter). */
let orphanedEngine: SharedEngine | null = null;

/** Drain budget before force-releasing: a normal generation finishes in
 *  seconds; a zombie (timed-out) completion must not pin the GPU forever. */
const RELEASE_DRAIN_MS = 5_000;
const FORCE_DRAIN_MS = 2_000;

let parkedEngine: SharedEngine | null = null;

export function getSharedEngine(): SharedEngine | null {
  return engine;
}

/** True when an engine handle is parked (weights resident, not referenced). */
export function hasParkedSharedEngine(): boolean {
  return parkedEngine !== null;
}

export function getSharedEngineModels(): string[] {
  return [...engineModels];
}

/** The model set the engine should keep resident (even before it is loaded).
 *  Callers use this to re-load the SAME model after a page reload or a
 *  backgrounded session instead of picking a different one. */
export function getResidentTargetModels(): string[] {
  return [...residentTarget];
}

/** Remember which model set should stay resident for the app lifetime.
 *  iOS keeps the engine resident across foreground returns; a failed
 *  teardown is retried on the next load instead of leaking the weights. */
export function setResidentTargetModels(ids: string[]): void {
  residentTarget = [...new Set(ids.filter(Boolean))];
  persistResidentTarget(residentTarget);
}

export function isSharedEngineReady(models: string[]): boolean {
  if (!engine || engineModels.length === 0) return false;
  return models.every((m) => engineModels.includes(m));
}

/** Request tracking so the foreground re-validation never interrupts a live generation. */
export function beginSharedRequest(): void {
  activeRequests += 1;
}
export function endSharedRequest(): void {
  activeRequests = Math.max(0, activeRequests - 1);
}
export function hasActiveSharedRequests(): boolean {
  return activeRequests > 0;
}

/** True while a model load/teardown is in flight (engine creation, reload or
 *  release). The foreground re-validation must not touch the engine during a
 *  load: interleaving a resetChat()/reload() with CreateMLCEngine or
 *  unload() is exactly the kind of GPU-process churn that blanks the page. */
export function isSharedEngineBusy(): boolean {
  return loading !== null;
}

/**
 * Module-level busy flag: true while a model LOAD is in flight (engine
 * creation, reload or release) OR a module's own manager reports work in
 * progress. Mirrors BrainForge's `isModelBusy` so every call site in the app
 * can ask "is a model load already running?" without threading hook refs
 * through — the guard that stops a second CreateMLCEngine from starting next
 * to an in-flight one (two weight sets in the GPU process is what exceeded
 * WKWebView's memory ceiling on the iPhone).
 */
let busyFlagged = false;
export function setSharedEngineBusyFlag(busy: boolean): void {
  busyFlagged = busy;
}
export function isModelBusy(): boolean {
  return loading !== null || busyFlagged;
}

/** Record a load/teardown failure. GPU-process-level errors mark the engine
 *  as needing a full page restart — the only reliable recovery in WKWebView,
 *  where a dead GPU process makes requestAdapter() return null forever. */
export function noteSharedEngineFailure(err: unknown): void {
  const text = String(err instanceof Error ? err.message : err);
  if (/compatible gpu|webgpu|gpu process|adapter|context lost/i.test(text)) engineBroken = true;
}
export function isSharedEngineBroken(): boolean {
  return engineBroken;
}
export function clearSharedEngineBroken(): void {
  engineBroken = false;
}

/**
 * Release the shared engine (and its GPU memory). Safe to call when no
 * engine is resident. The next load rebuilds from cache.
 *
 * If generations are in flight the release waits briefly for them to drain,
 * then interrupts anything still stuck and releases anyway — a GPU that stays
 * busy is exactly the state the caller is trying to escape, and silently
 * no-oping here left the weights resident while the app believed it was free.
 */
export async function releaseSharedEngine(
  drainMs = RELEASE_DRAIN_MS,
  forceMs = FORCE_DRAIN_MS,
  options: { keepResident?: boolean } = {},
): Promise<void> {
  if (activeRequests > 0) {
    if (!(await waitForIdleRequests(drainMs))) {
      // Still busy: stop any zombie generation inside the engine, then give
      // it a short final grace period before tearing down regardless.
      try { await (engine as any)?.interruptGenerate?.(); } catch { /* engine may be idle */ }
      await waitForIdleRequests(forceMs);
    }
  }
  // Keep-resident mode: park the engine handle instead of unloading it.
  // iOS/iPadOS defaults to parking — its WKWebView memory ceiling is what the
  // unload/reload churn exceeds (unload() + a later CreateMLCEngine pushes
  // the full weight set through the GPU process twice). The parked handle
  // keeps its weights in GPU memory (KV cache cleared) and the next load
  // re-adopts it. Callers may force the decision with `keepResident`.
  const park = options.keepResident ?? isIOSPlatform();
  if (park && engine) {
    try { await (engine as any).resetChat(); } catch { /* noop */ }
    parkedEngine = engine;
    engine = null;
    engineModels = [];
    loading = null;
    return;
  }
  const current = engine;
  engine = null;
  engineModels = [];
  loading = null;
  if (!current) {
    await reclaimOrphanedEngine();
    return;
  }
  try {
    await current.unload();
    orphanedEngine = null;
  } catch {
    // unload() failed (GPU process wedged by a zombie generation, or it
    // already died): remember the handle so the next load retries the
    // teardown instead of leaking the weights behind the app's back.
    orphanedEngine = current;
  }
}

/** Retry tearing down an engine whose unload() failed earlier. Called before
 *  building a new engine so a lingering handle cannot block the GPU adapter. */
export async function reclaimOrphanedEngine(): Promise<void> {
  const zombie = orphanedEngine;
  if (!zombie) return;
  orphanedEngine = null;
  try { await (zombie as any).interruptGenerate?.(); } catch { /* noop */ }
  try { await zombie.unload(); } catch { /* give up on this handle */ }
}

/** Wait for active generations to drain before swapping/reloading the engine. */
async function waitForIdleRequests(timeoutMs = 30_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (activeRequests > 0) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return true;
}

export interface EnsureModelsOptions {
  /** Builds a fresh engine when none is resident yet. */
  create: (modelIds: string[]) => Promise<SharedEngine>;
  /**
   * Optional veto on swapping the resident model set: return false when the
   * wanted models are NOT actually available to this caller (e.g. their
   * weights are not on this device) and the current models should stay
   * resident instead of being reloaded away. Ignored when nothing is
   * resident (nothing to protect) or the caller must create an engine.
   */
  canSwap?: (resident: string[], wanted: string[]) => boolean | Promise<boolean>;
  /**
   * Optional model-preparation stage that runs BEFORE engine creation, inside
   * the broker's in-flight `loading` promise. iOS registers the Background
   * Assets pack download here: the pack (~1 GB) must be installed before
   * CreateMLCEngine starts, and any concurrent loader must see the broker as
   * BUSY and wait instead of starting its own pack download + engine next to
   * this one — two concurrent ~1 GB loads through WKWebView's memory ceiling
   * is the blackouts/restarts seen during the model download.
   */
  prepare?: (modelIds: string[]) => Promise<void>;
}

/**
 * Ensure the shared engine serves exactly `wanted` models.
 *
 * - Already resident with the wanted models -> returns immediately.
 * - Resident with different models -> reload() in place (no second engine).
 * - Nothing resident -> calls `create` once (concurrent callers share it).
 */
export async function ensureSharedModels(
  wanted: string[],
  opts: EnsureModelsOptions,
): Promise<SharedEngine | null> {
  const target = wanted.filter(Boolean);
  if (target.length === 0) return engine;

  // Remember the wanted set as the app's resident model so a page reload or
  // a backgrounded session restores the SAME model without user interaction.
  setResidentTargetModels(target);

  if (engine && isSharedEngineReady(target)) return engine;

  if (loading) {
    // A load is already in flight; if it lands on the wanted models, reuse it.
    const inFlight = await loading.catch(() => null);
    if (inFlight && isSharedEngineReady(target)) return inFlight;
  }

  const run = async (): Promise<SharedEngine | null> => {
    // Model preparation (Background Assets pack download on iOS) runs FIRST,
    // inside this in-flight `loading` promise: a concurrent ensureSharedModels
    // call for the same or another model awaits this promise above instead of
    // starting a second pack download + engine next to this one.
    if (opts.prepare) {
      await opts.prepare(target);
    }
    // A reload/build can evict the weights out from under a live generation
    // on iOS WKWebView (GPU-process crash). Drain active requests first.
    if (!(await waitForIdleRequests())) {
      throw new Error("A local AI generation is still in progress — wait a moment and try again.");
    }
    // iOS keep-resident: a previously PARKED engine (released with
    // keepResident instead of unload()) still holds its weights in GPU
    // memory — re-adopt it instead of churning the weights through a fresh
    // CreateMLCEngine. A parked engine whose weights were evicted mid-park
    // fails the health probe and is dropped for the normal create path.
    if (!engine && parkedEngine) {
      const candidate = parkedEngine;
      parkedEngine = null;
      try {
        await Promise.race([
          (candidate as any).resetChat(),
          new Promise((_, reject) => setTimeout(() => reject(new Error("adopt timeout")), 6000)),
        ]);
        engine = candidate;
        engineModels = [...target];
        return engine;
      } catch {
        try { await (candidate as any).unload(); } catch { /* give up on it */ }
      }
    }
    if (engine && !isSharedEngineReady(target)) {
      // Same engine, different model set: reload in place instead of
      // allocating a second engine next to it. But first give the caller a
      // chance to veto the swap — a reload churns the full weight set
      // through the GPU, and on iOS the caller may not even have the wanted
      // model's weights on device (Background Assets pack missing), in
      // which case the reload would fail and evict a model that WAS usable.
      if (opts.canSwap) {
        const allowed = await Promise.resolve(opts.canSwap(getSharedEngineModels(), target)).catch(() => true);
        if (!allowed) return engine;
      }
      try {
        await (engine as any).reload(target, target.map(() => SHARED_CHAT_OPTS));
        engineModels = [...target];
        return engine;
      } catch {
        // Reload failed (often the GPU process died). Drop and rebuild.
        await releaseSharedEngine();
      }
    }
    if (!engine) {
      // A previously failed teardown may still hold the GPU adapter — retry
      // its unload before allocating a second engine next to it.
      await reclaimOrphanedEngine();
      engine = await opts.create(target);
      engineModels = [...target];
    }
    return engine;
  };

  loading = run().finally(() => {
    loading = null;
  });
  return loading;
}

/**
 * Re-validate the shared engine after the app returns to the foreground
 * (Home-button backgrounding can have iOS reclaim GPU memory). Silently
 * reloads from cache when the engine was lost; never throws, and never
 * touches the engine while a generation is in flight.
 *
 * Returns true when the engine survived (or was restored), false when it is
 * gone for good (GPU process died) — callers can then surface "Restart AI
 * engine" instead of leaving the user with a model that silently never comes
 * back.
 */
export async function revalidateSharedEngine(): Promise<boolean> {
  if (!engine || engineModels.length === 0) return true; // nothing resident — nothing to fix
  if (activeRequests > 0) return true; // a live generation proves the GPU works
  if (loading) return true; // a load/teardown is in flight — do not interleave
  const models = [...engineModels];
  try {
    // Touch the GPU state without decoding a token: `resetChat()` clears the
    // KV cache and rejects/hangs if iOS reclaimed the GPU process. Running a
    // real completion here on every foreground return can itself trigger the
    // jetsam kill it is trying to detect.
    await Promise.race([
      (engine as any).resetChat(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("revalidate timeout")), 6000),
      ),
    ]);
    return true;
  } catch {
    if (!(await waitForIdleRequests())) return true;
    try {
      await (engine as any).reload(models, models.map(() => SHARED_CHAT_OPTS));
      return true;
    } catch {
      // reload() failed too: the GPU process is gone. requestAdapter() will
      // keep returning null until the page reloads — flag it so the UI can
      // offer "Restart AI engine" instead of a load that can never succeed.
      engineBroken = true;
      await releaseSharedEngine();
      return false;
    }
  }
}

/**
 * Restore the resident model after the page reloaded (crash recovery,
 * "Restart AI engine", or a fresh launch). Loads the model set remembered by
 * the last successful ensureSharedModels() call — persisted in localStorage,
 * so it survives even a full app restart.
 *
 * Returns the loaded engine, or null when nothing was persisted or the load
 * failed (the caller's normal load path takes over and reports the error).
 */
export async function restoreResidentModel(
  create: (modelIds: string[]) => Promise<SharedEngine>,
  prepare?: (modelIds: string[]) => Promise<void>,
): Promise<SharedEngine | null> {
  const target = residentTarget.length > 0 ? residentTarget : readPersistedResidentModels();
  if (target.length === 0) return null;
  if (engine && isSharedEngineReady(target)) return engine;
  setSharedEngineBusyFlag(true);
  try {
    return await ensureSharedModels(target, { create, prepare });
  } catch {
    // A failed restore must not surface an error dialog — the user's next
    // explicit load reports it through the normal path.
    return null;
  } finally {
    setSharedEngineBusyFlag(false);
  }
}

// When the user leaves the app (Home button) and comes back, iOS may have
// reclaimed the GPU process. Silently restore the engine from cache so the
// model is available again without the user having to reload it manually.
//
// The engine handle is only swapped out when revalidation actually fails, and
// a failure sets the broken flag so the UI offers "Restart AI engine". Losing
// the engine handle WITHOUT flagging it is what used to happen after a
// backgrounded session: the model lingered in the GPU process while the app
// believed nothing was loaded, and later loads could not obtain an adapter
// ("WebGPU unavailable") until the app happened to restart.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && engine) {
      void revalidateSharedEngine().catch(() => {
        // revalidate never rejects, but a defensive catch keeps a rejection
        // from becoming an unhandled error in the console.
      });
    }
  });
}