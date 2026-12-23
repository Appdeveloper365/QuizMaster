import type { ChatCompletionMessageParam } from "@mlc-ai/web-llm";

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

let engine: SharedEngine | null = null;
let engineModels: string[] = [];
let loading: Promise<SharedEngine | null> | null = null;
let activeRequests = 0;

export function getSharedEngine(): SharedEngine | null {
  return engine;
}

export function getSharedEngineModels(): string[] {
  return [...engineModels];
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

/**
 * Release the shared engine (and its GPU memory). Safe to call when no
 * engine is resident. The next load rebuilds from cache.
 */
export async function releaseSharedEngine(): Promise<void> {
  const current = engine;
  engine = null;
  engineModels = [];
  loading = null;
  if (!current) return;
  try {
    await current.unload();
  } catch {
    // Engine may already be gone (GPU process restarted); nothing to free.
  }
}

export interface EnsureModelsOptions {
  /** Builds a fresh engine when none is resident yet. */
  create: (modelIds: string[]) => Promise<SharedEngine>;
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

  if (engine && isSharedEngineReady(target)) return engine;

  if (loading) {
    // A load is already in flight; if it lands on the wanted models, reuse it.
    const inFlight = await loading.catch(() => null);
    if (inFlight && isSharedEngineReady(target)) return inFlight;
  }

  const run = async (): Promise<SharedEngine | null> => {
    if (engine && !isSharedEngineReady(target)) {
      // Same engine, different model set: reload in place instead of
      // allocating a second engine next to it.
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
 */
export async function revalidateSharedEngine(): Promise<SharedEngine | null> {
  if (!engine || engineModels.length === 0) return null;
  if (activeRequests > 0) return engine;
  const models = [...engineModels];
  try {
    // Touch the engine: if the GPU process died, this rejects or hangs.
    await Promise.race([
      (engine as any).chat.completions.create(
        {
          model: models[0],
          messages: [{ role: "user", content: "ok" }] as ChatCompletionMessageParam[],
          max_tokens: 1,
          temperature: 0,
        },
        undefined,
      ),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("revalidate timeout")), 8000),
      ),
    ]);
    return engine;
  } catch {
    try {
      await (engine as any).reload(models, models.map(() => SHARED_CHAT_OPTS));
      return engine;
    } catch {
      await releaseSharedEngine();
      return null;
    }
  }
}

// When the user leaves the app (Home button) and comes back, iOS may have
// reclaimed the GPU process. Silently restore the engine from cache so the
// model is available again without the user having to reload it manually.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && engine) {
      void revalidateSharedEngine();
    }
  });
}