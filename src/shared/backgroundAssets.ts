/* Apple Background Assets integration (iOS 26+ native plugin).
 *
 * Large WebLLM models ship as App Store *managed asset packs* (see
 * scripts/package-model-assets.sh + BACKGROUND-ASSETS.md) instead of living
 * in the app binary. The native plugin (plugins/quizmaster-background-assets)
 * downloads packs via AssetPackManager and serves their files to the WebView
 * through same-origin `/_ba-models/...` URLs served by the native plugin.
 *
 * This module:
 *  - registers the native plugin (with a no-op web fallback so browser and
 *    Android builds are unaffected),
 *  - reports which model packs are installed locally,
 *  - rewrites the WebLLM app config so installed packs load from
 *    same-origin /_ba-models/ URLs instead of HuggingFace.
 *
 * Everything degrades gracefully: no plugin (web/Android), iOS < 26, or a
 * missing bundled-manifest.json all fall back to the stock download flow.
 */

import { registerPlugin } from "@capacitor/core";
import { buildAppConfig, getBundledModels } from "@/shared/bundled";

export interface PackStatus {
  modelId: string;
  packId: string;
  installed: boolean;
  downloading: boolean;
  progress: number;
  error?: string;
}

interface BackgroundAssetsPlugin {
  isAvailable(): Promise<{ available: boolean; reason?: string }>;
  packStatus(options?: { modelIds?: string[] }): Promise<{ packs: PackStatus[] }>;
  downloadPack(options: { modelId: string }): Promise<void>;
  localBaseURL(options: { modelId: string }): Promise<{ url: string }>;
  addListener(
    eventName: "downloadProgress",
    listenerFunc: (data: { modelId: string; progress: number; error?: string }) => void
  ): Promise<{ remove: () => Promise<void> }>;
}

/** No-op web implementation — Background Assets is iOS-only. */
const webImpl = {
  isAvailable: async () => ({ available: false as const, reason: "Background Assets is iOS-only" }),
  packStatus: async () => ({ packs: [] as PackStatus[] }),
  downloadPack: async () => {
    throw new Error("Background Assets is iOS-only");
  },
  localBaseURL: async () => {
    throw new Error("Background Assets is iOS-only");
  },
  addListener: async () => ({ remove: async () => {} }),
};

export const BackgroundAssets = registerPlugin<BackgroundAssetsPlugin>("BackgroundAssets", {
  web: async () => webImpl,
});

let installedPromise: Promise<Set<string>> | null = null;

/** Model ids whose asset pack is installed locally on this device. */
export function getInstalledPackModels(): Promise<Set<string>> {
  return (installedPromise ??= (async () => {
    try {
      const { available } = await BackgroundAssets.isAvailable();
      if (!available) return new Set<string>();
      const { packs } = await BackgroundAssets.packStatus();
      return new Set(packs.filter((p) => p.installed).map((p) => p.modelId));
    } catch {
      return new Set<string>();
    }
  })());
}

export async function isPackInstalled(id: string): Promise<boolean> {
  return (await getInstalledPackModels()).has(id);
}

/** Drop the cached pack-status snapshot (call after a download completes). */
export function refreshInstalledPacks(): void {
  installedPromise = null;
}

/* ── download-progress watchdog ──────────────────────────────────────────
 * The mid-download blackout class (builds ≤ 41): the pack download reaches
 * ~50%, the WKWebView web-content process is jetsam-killed, Capacitor
 * restarts the page and the download begins again — a loop. The download
 * itself runs NATIVELY (AssetPackManager), so the fix is to keep the web
 * side quiet and RESILIENT:
 *  • throttle the native progress relay before it crosses the bridge
 *    (every update otherwise re-renders the whole React tree),
 *  • track the last observed fraction + timestamp, so a caller whose page
 *    was restarted can ask "is the native download still progressing?"
 *    instead of blindly starting a second one.
 */

/** Minimum milliseconds between relayed progress events per model. */
const PROGRESS_THROTTLE_MS = 1000;
/** A download with no progress for this long is considered dead. */
export const DOWNLOAD_STALL_MS = 120_000;

/** Latest relayed fraction per model id (+ when it was last seen moving). */
const progressState = new Map<string, { fraction: number; at: number }>();
/** Throttle bookkeeping: last event forwarded to JS per model. */
const lastEmitted = new Map<string, { fraction: number; at: number }>();
let progressListener: { remove: () => Promise<void> } | null = null;
let progressListenerWanted = false;

function subscribeProgressListener(): void {
  if (progressListener || typeof document === "undefined") return;
  progressListenerWanted = true;
  void (async () => {
    try {
      const { available } = await BackgroundAssets.isAvailable();
      if (!available || !progressListenerWanted) return;
      progressListener = await BackgroundAssets.addListener("downloadProgress", (data) => {
        const now = Date.now();
        const prev = progressState.get(data.modelId);
        // Forward progress only when it MOVED (or 2s passed since the last
        // forward) — a stalled stream must not re-render the UI every tick.
        const moved = !prev || data.progress > prev.fraction;
        if (moved) progressState.set(data.modelId, { fraction: data.progress, at: now });
        const last = lastEmitted.get(data.modelId);
        const stale = !last || now - last.at >= PROGRESS_THROTTLE_MS;
        if ((moved && stale) || data.error || data.progress >= 1) {
          lastEmitted.set(data.modelId, { fraction: data.progress, at: now });
          window.dispatchEvent(
            new CustomEvent("qm-pack-progress", {
              detail: { modelId: data.modelId, progress: data.progress, error: data.error },
            })
          );
        }
      });
    } catch {
      /* plugin missing — the watchdog simply has no progress signal */
    }
  })();
}

/**
 * Progress of a pack download as seen by THIS page: last fraction and
 * timestamp, or null when no progress was ever observed. A page restart
 * clears this map (module state) but the NATIVE download keeps running —
 * that is exactly what ensureModelPack's stall check exploits.
 */
export function getPackProgress(modelId: string): { fraction: number; at: number } | null {
  const state = progressState.get(modelId);
  return state ? { ...state } : null;
}

/**
 * App-wide, serialized Background Assets pack preparation for a model.
 *
 * Both modules used to run their own `downloadPack` loop before touching the
 * broker: Strike's restore/preload downloaded the pack OUTSIDE any busy flag,
 * so BrainForge's boot precache (which only checks whether the pack is
 * ALREADY installed) could start its own pack download + CreateMLCEngine
 * while Strike's was still running — two ~1 GB downloads plus two engine
 * loads through WKWebView's memory ceiling, which is the blackout/restart
 * seen DURING the model download on the iPhone.
 *
 * This helper dedupes by model (concurrent callers share one promise) and
 * chains downloads across models, so the pack is fetched exactly once per
 * process no matter how many call sites ask for it.
 */
const packDownloads = new Map<string, Promise<void>>();
let packQueue: Promise<void> = Promise.resolve();

/** Ensure the model's pack is installed, downloading it exactly once app-wide. */
export function ensureModelPack(modelId: string): Promise<void> {
  let task = packDownloads.get(modelId);
  if (!task) {
    task = packQueue
      .then(async () => {
        if (await isPackInstalled(modelId)) return;
        // Watchdog resume: after a mid-download page restart the native
        // AssetPackManager download is STILL RUNNING (it lives in the system
        // daemon, not this page). Blindly calling downloadPack() again races
        // a second ensureLocalAvailability against the first. Re-ask the
        // native side for the pack's real status first: when a download is
        // in flight AND still progressing, wait on it instead of restarting.
        await resumeOrStart(modelId);
        refreshInstalledPacks(); // drop the stale "not installed" snapshot
      })
      // The queue chain must not reject (a failed model must not wedge later
      // downloads); the per-model promise below keeps the rejection for its
      // own callers.
      .catch((error) => {
        packDownloads.delete(modelId); // a later caller may retry this model
        throw error;
      });
    packDownloads.set(modelId, task);
    packQueue = task.then(
      () => undefined,
      () => undefined,
    );
  }
  return task;
}

/**
 * Start (or resume) the pack download with a stall watchdog. Returns when
 * the pack is installed. A download whose progress has not moved for
 * DOWNLOAD_STALL_MS is treated as dead: the promise rejects so a later
 * caller can retry — better a visible error than an infinite stall.
 */
async function resumeOrStart(modelId: string): Promise<void> {
  subscribeProgressListener();
  progressState.delete(modelId); // fresh observation window for this attempt
  // Resume check: is the native side already downloading this pack?
  let downloading = false;
  try {
    const { packs } = await BackgroundAssets.packStatus({ modelIds: [modelId] });
    downloading = packs.some((p) => p.modelId === modelId && p.downloading && !p.installed);
  } catch {
    /* no status — fall through to a plain download */
  }
  if (downloading) {
    // The native download survived (at least) this page restart. Wait for
    // its progress stream instead of issuing a competing download.
    await waitForNativeDownload(modelId);
    return;
  }
  await BackgroundAssets.downloadPack({ modelId });
}

/** Await a live native download until it finishes or its progress stalls. */
async function waitForNativeDownload(modelId: string): Promise<void> {
  const deadline = () => Date.now() + DOWNLOAD_STALL_MS;
  let last = Date.now();
  let lastFraction = -1;
  for (;;) {
    // Re-check the installed snapshot first (the download may have finished
    // between polls).
    refreshInstalledPacks();
    if (await isPackInstalled(modelId).catch(() => false)) return;
    const state = getPackProgress(modelId);
    if (state) {
      if (state.fraction > lastFraction) {
        lastFraction = state.fraction;
        last = Date.now();
      }
      if (Date.now() - last > DOWNLOAD_STALL_MS) {
        throw new Error(
          `Model pack download stalled at ${Math.round(lastFraction * 100)}% (no progress for ${Math.round(DOWNLOAD_STALL_MS / 1000)}s).`
        );
      }
    } else if (Date.now() > deadline()) {
      // No progress signal at all (listener not up yet): give the native
      // download one more status poll before declaring it dead.
      let stillDownloading = false;
      try {
        const { packs } = await BackgroundAssets.packStatus({ modelIds: [modelId] });
        stillDownloading = packs.some((p) => p.modelId === modelId && p.downloading);
      } catch { /* treat as dead */ }
      if (!stillDownloading) return; // finished (or never started) — re-check below
      throw new Error(`Model pack download stalled (no progress signal for ${Math.round(DOWNLOAD_STALL_MS / 1000)}s).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
    refreshInstalledPacks();
    if (await isPackInstalled(modelId).catch(() => false)) return;
  }
}

/** Test helper: forget in-flight pack downloads (fresh process semantics). */
export function clearPackDownloadsForTest(): void {
  packDownloads.clear();
  packQueue = Promise.resolve();
  installedPromise = null;
  progressState.clear();
  lastEmitted.clear();
}

/**
 * Merge Background-Assets-installed packs into the WebLLM app config.
 * Runs on top of buildAppConfig (bundled-in-binary models); for each
 * installed pack the model + runtime wasm URLs are rewritten to the
 * same-origin /_ba-models/ path so the engine reads from the asset pack
 * instead of downloading from HuggingFace. Same-origin matters: WebLLM's
 * fetch layer rejects non-http(s) schemes ("request URL is not http/https"),
 * so a custom scheme cannot be used.
 *
 * Requires public/models/bundled-manifest.json (written by fetch-model.mjs,
 * same prerequisite as packaging the .aar) to know the runtime wasm file
 * name; models without a manifest entry keep the stock flow.
 */
export async function buildAppConfigWithPacks(prebuiltAppConfig: any): Promise<any> {
  const config = await buildAppConfig(prebuiltAppConfig);
  const installed = await getInstalledPackModels();
  if (!config?.model_list) return config;
  const bundled = await getBundledModels();
  const modelList = config.model_list.map((m: any) => {
    if (installed.has(m.model_id)) {
      const modelLib = bundled.get(m.model_id)?.modelLib;
      if (modelLib) {
        // ABSOLUTE URL, and it must already end in /resolve/main/:
        //  - WebLLM parses ModelRecord.model with `new URL(model)` and NO base
        //    (cleanModelUrl), so a relative path throws on device ("Invalid
        //    URL" — the "model cannot be parsed as URL" crash, build 15).
        //  - cleanModelUrl appends "resolve/main/" to any URL that doesn't
        //    already contain one, so the engine would fetch
        //    /_ba-models/<id>/resolve/main/<file>; the native router strips
        //    that segment when resolving files inside the asset pack.
        const origin =
          typeof location !== "undefined" && location.origin
            ? location.origin
            : "capacitor://localhost";
        return {
          ...m,
          model: `${origin}/_ba-models/${m.model_id}/resolve/main/`,
          model_lib: `${origin}/_ba-models/${m.model_id}/${modelLib}`,
        };
      }
      return m; // no manifest entry — keep stock HuggingFace flow
    }
    // iOS: buildAppConfig rewrote bundled models to /models/<id>/, but the
    // iOS bundle STRIPS the weights (they ship as asset packs). Pointing the
    // engine there 404s ("load failed"). When the pack is not installed yet,
    // restore the stock HuggingFace entry from the prebuilt config instead.
    if (bundled.has(m.model_id) && isIOSPlatform()) {
      const original = prebuiltAppConfig?.model_list?.find(
        (o: any) => o?.model_id === m.model_id
      );
      if (original) return original;
    }
    return m;
  });
  return { ...config, model_list: modelList };
}

/** True on iOS/iPadOS (mirrors strike's isIOSPlatform without the import cycle). */
function isIOSPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1)
  );
}