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
  if (!installed.size || !config?.model_list) return config;
  const bundled = await getBundledModels();
  const modelList = config.model_list.map((m: any) => {
    if (!installed.has(m.model_id)) return m;
    const modelLib = bundled.get(m.model_id)?.modelLib;
    if (!modelLib) return m; // no manifest entry — keep stock HuggingFace flow
    return {
      ...m,
      model: `/_ba-models/${m.model_id}/`,
      model_lib: `/_ba-models/${m.model_id}/${modelLib}`,
    };
  });
  return { ...config, model_list: modelList };
}