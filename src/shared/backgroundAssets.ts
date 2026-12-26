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
        await BackgroundAssets.downloadPack({ modelId });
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

/** Test helper: forget in-flight pack downloads (fresh process semantics). */
export function clearPackDownloadsForTest(): void {
  packDownloads.clear();
  packQueue = Promise.resolve();
  installedPromise = null;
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