/* Model-cache lifecycle.
 *
 * WebLLM stores downloaded weights in the browser's Cache API / IndexedDB,
 * which normally persists forever. Both quiz modules opt into session-scoped
 * caching instead: weights are deleted when the app is closed, so a browser
 * that is rarely reopened never accumulates gigabytes of stale model files.
 *
 * Flow:
 *   • On app start (page load) any previously cached weights are wiped —
 *     after a real close the engine is gone, so nothing can be using them.
 *   • When the tab is truly closed (pagehide with persisted=false, i.e. the
 *     user navigated away or the browser is shutting down — NOT a
 *     back/forward-cache freeze) the engine is unloaded and the cache is
 *     deleted before the page goes away.
 *   • In-app navigation (SageStrike ⇄ BrainForge) never triggers cleanup —
 *     the shared engine stays resident and the weights stay cached, so
 *     switching modules keeps instant loads.
 */

/** Cache names WebLLM's cache API backend uses (weights + compile hints). */
const MODEL_CACHE_PREFIXES = ["webllm", "webllm-models", "webllm-model-info", "webllm-compile-hints"];

/** Delete every WebLLM model cache. Best-effort: never throws. */
export async function clearWebLLMCaches(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => MODEL_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix)))
        .map((name) => caches.delete(name).catch(() => undefined)),
    );
  } catch {
    /* cache API unavailable — nothing to clean */
  }
}

/**
 * Register cache cleanup for real app closes. Returns a dispose function
 * (call on unmount in tests / SPA teardown).
 *
 * @param unloadEngine optional — unloads the resident engine first so GPU
 *   memory is released before the weights are deleted.
 */
export function registerModelCacheCleanup(unloadEngine?: () => Promise<void> | void): () => void {
  if (typeof window === "undefined") return () => undefined;

  // Delete the cache when the app is really going away. `pagehide` with
  // persisted=false fires on navigation away / browser close / app quit; a
  // back/forward-cache freeze keeps persisted=true and must NOT delete
  // (the user can come back to a working app).
  let cleaned = false;
  const onPageHide = (event: Event) => {
    if ((event as PageTransitionEvent).persisted || cleaned) return;
    cleaned = true;
    void (async () => {
      try {
        await unloadEngine?.();
      } catch {
        /* engine teardown is best-effort */
      }
      await clearWebLLMCaches();
    })();
  };
  window.addEventListener("pagehide", onPageHide);

  return () => window.removeEventListener("pagehide", onPageHide);
}