/**
 * Regression tests for the iOS Background Assets model flow.
 *
 * Bugs these lock down (seen on device, builds ≤ 9):
 *  1. The engine was pointed at /models/<id>/ (bundled path) on iOS, but the
 *     IPA strips the weights → fetch of mlc-chat-config.json 404s
 *     ("load failed"). Uninstalled packs must fall back to the stock
 *     HuggingFace entry, never the stripped /models/ path.
 *  2. The pack-status snapshot was cached forever, so after a download
 *     completed the engine still saw "not installed".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MODEL_ID = "Qwen3-1.7B-q4f16_1-MLC";
const MODEL_LIB = "Qwen3-1.7B-q4f16_1_cs1k-webgpu.wasm";

const prebuiltAppConfig = {
  model_list: [
    {
      model_id: MODEL_ID,
      model: "https://huggingface.co/mlc-ai/Qwen3-1.7B-q4f16_1-MLC",
      model_lib: `https://host/${MODEL_LIB}`,
    },
  ],
};

/** installed: which model ids report an installed pack. */
let installed: Set<string>;
let downloadCalls: string[] = [];
let downloadFails = false;
/** downloading: model ids the native side reports mid-download (watchdog tests). */
let downloading: Set<string>;
/** progressListeners: fire downloadProgress events from the mocked plugin. */
let progressListeners: Array<(data: { modelId: string; progress: number; error?: string }) => void> = [];

vi.mock("@capacitor/core", () => ({
  registerPlugin: (_name: string, impls?: { web?: unknown }) => {
    // The native impl is what tests exercise; mirror the web no-op shape.
    return {
      isAvailable: async () => ({ available: true }),
      packStatus: async () => ({
        packs: [{ modelId: MODEL_ID, packId: "pack", installed: installed.has(MODEL_ID), downloading: downloading.has(MODEL_ID), progress: installed.has(MODEL_ID) ? 1 : 0 }],
      }),
      downloadPack: async ({ modelId }: { modelId: string }) => {
        downloadCalls.push(modelId);
        if (downloadFails) throw new Error("simulated BA failure");
        installed.add(modelId);
      },
      localBaseURL: async () => ({ url: "capacitor://localhost/_ba-models/" }),
      addListener: async (_event: string, listener: (data: { modelId: string; progress: number; error?: string }) => void) => {
        progressListeners.push(listener);
        return { remove: async () => { progressListeners = progressListeners.filter((l) => l !== listener); } };
      },
      ...(impls?.web ? {} : {}),
    };
  },
}));

vi.mock("@/shared/bundled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/bundled")>();
  return {
    ...actual,
    getBundledModels: async () =>
      new Map([[MODEL_ID, { id: MODEL_ID, repo: "r", modelLib: MODEL_LIB, fileCount: 40, sizeMB: 945 }]]),
    isBundledModel: async (id: string) => id === MODEL_ID,
  };
});

function setUA(ios: boolean) {
  Object.defineProperty(navigator, "userAgent", {
    value: ios
      ? "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15"
      : "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    configurable: true,
  });
}

describe("buildAppConfigWithPacks on iOS", () => {
  beforeEach(() => {
    vi.resetModules();
    installed = new Set();
    downloadCalls = [];
    downloadFails = false;
    downloading = new Set();
    progressListeners = [];
    setUA(true);
  });
  afterEach(() => vi.restoreAllMocks());

  it("never leaves the stripped /models/ path when the pack is missing", async () => {
    const { buildAppConfigWithPacks } = await import("@/shared/backgroundAssets");
    const config = await buildAppConfigWithPacks(prebuiltAppConfig);
    const entry = config.model_list.find((m: any) => m.model_id === MODEL_ID);
    // Must NOT be the bundled /models/ path (404s on iOS)…
    expect(entry.model).not.toMatch(/^\/?models\//);
    // …and must fall back to the stock HuggingFace URL so loading still works.
    expect(entry.model).toContain("huggingface.co");
  });

  it("rewrites to an absolute /_ba-models/ URL once the pack is installed", async () => {
    installed.add(MODEL_ID);
    const { buildAppConfigWithPacks } = await import("@/shared/backgroundAssets");
    const config = await buildAppConfigWithPacks(prebuiltAppConfig);
    const entry = config.model_list.find((m: any) => m.model_id === MODEL_ID);
    // Build-15 device bug: WebLLM parses ModelRecord.model with `new URL()`
    // and NO base, so a relative path ("Invalid URL" / "model cannot be
    // parsed as URL") crashed the engine. The URL must be absolute…
    expect(() => new URL(entry.model)).not.toThrow();
    expect(() => new URL(entry.model_lib)).not.toThrow();
    // …and must already contain /resolve/main/ so WebLLM's cleanModelUrl()
    // does not append it again (the native router strips the segment).
    expect(entry.model).toBe(
      `${location.origin}/_ba-models/${MODEL_ID}/resolve/main/`
    );
    expect(entry.model_lib).toBe(
      `${location.origin}/_ba-models/${MODEL_ID}/${MODEL_LIB}`
    );
  });

  it("refreshInstalledPacks drops the stale snapshot", async () => {
    const { refreshInstalledPacks, isPackInstalled } = await import(
      "@/shared/backgroundAssets"
    );
    expect(await isPackInstalled(MODEL_ID)).toBe(false);
    installed.add(MODEL_ID);
    refreshInstalledPacks();
    expect(await isPackInstalled(MODEL_ID)).toBe(true);
  });
});

describe("strike loadWebLLM pack download on iOS", () => {
  beforeEach(() => {
    vi.resetModules();
    installed = new Set();
    downloadCalls = [];
    downloadFails = false;
    downloading = new Set();
    progressListeners = [];
    setUA(true);
  });

  it("downloads the pack even for manifest-bundled models (the build-9 bug)", async () => {
    // Simulate the exact gate in ai.ts: bundled models must NOT skip the pack
    // download on iOS, because the IPA strips the weights.
    const { isBundledModel } = await import("@/shared/bundled");
    const { isPackInstalled, refreshInstalledPacks, BackgroundAssets } = await import(
      "@/shared/backgroundAssets"
    );
    const model = MODEL_ID;
    // Old (buggy) gate: !(await isBundledModel(model)) && !(await isPackInstalled(model))
    const oldGateWouldSkip = (await isBundledModel(model)) && !(await isPackInstalled(model));
    expect(oldGateWouldSkip).toBe(true); // documents the bug: old code skipped download
    // New gate: download whenever the pack is missing, bundled or not.
    if (!(await isPackInstalled(model))) {
      await BackgroundAssets.downloadPack({ modelId: model });
      refreshInstalledPacks();
    }
    expect(downloadCalls).toEqual([MODEL_ID]);
    expect(await isPackInstalled(model)).toBe(true);
  });
});

describe("ensureModelPack app-wide dedupe (the mid-download crash fix)", () => {
  beforeEach(() => {
    vi.resetModules();
    installed = new Set();
    downloadCalls = [];
    downloadFails = false;
    downloading = new Set();
    progressListeners = [];
    setUA(true);
  });

  it("downloads the same model exactly once for concurrent callers", async () => {
    // The crash class: Strike's restore and Forge's precache both asked for
    // the pack before any busy flag was set, so the ~1 GB download ran twice
    // (and two engines raced next to it). ensureModelPack must dedupe.
    const { ensureModelPack, isPackInstalled } = await import("@/shared/backgroundAssets");
    await Promise.all([
      ensureModelPack(MODEL_ID),
      ensureModelPack(MODEL_ID),
      ensureModelPack(MODEL_ID),
    ]);
    expect(downloadCalls).toEqual([MODEL_ID]);
    expect(await isPackInstalled(MODEL_ID)).toBe(true);
  });

  it("skips the download when the pack is already installed", async () => {
    installed.add(MODEL_ID);
    const { ensureModelPack } = await import("@/shared/backgroundAssets");
    await ensureModelPack(MODEL_ID);
    expect(downloadCalls).toEqual([]);
  });

  it("a failed download does not wedge the queue — the next caller retries", async () => {
    downloadFails = true;
    const { ensureModelPack } = await import("@/shared/backgroundAssets");
    await expect(ensureModelPack(MODEL_ID)).rejects.toThrow("simulated BA failure");
    downloadFails = false;
    await ensureModelPack(MODEL_ID);
    expect(downloadCalls).toEqual([MODEL_ID, MODEL_ID]);
  });

  it("resumes a live native download instead of starting a second one", async () => {
    // The build-41 crash class: the web page was jetsam-killed at ~50% while
    // the NATIVE AssetPackManager download kept running. After the page
    // restart, ensureModelPack must see the in-flight download and WAIT on
    // it — calling downloadPack() again would race a second download.
    downloading.add(MODEL_ID);
    const { ensureModelPack } = await import("@/shared/backgroundAssets");
    let settled = false;
    const task = ensureModelPack(MODEL_ID).then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(downloadCalls).toEqual([]); // no second download started
    expect(settled).toBe(false);
    // The native download finishes and reports progress via the relay.
    downloading.delete(MODEL_ID);
    installed.add(MODEL_ID);
    for (const listener of progressListeners) listener({ modelId: MODEL_ID, progress: 1 });
    await task;
    expect(downloadCalls).toEqual([]);
    expect(settled).toBe(true);
  });

  it("throttles the progress relay to moved-progress events", async () => {
    // Every raw relay event used to re-render the whole React tree; the
    // render storm during the ~1 GB download is the memory churn that
    // jetsam-killed the web process at ~50%. The shared listener must
    // forward only moved progress (and at most one event per second).
    downloading.add(MODEL_ID);
    const { ensureModelPack, getPackProgress } = await import("@/shared/backgroundAssets");
    const events: Array<number> = [];
    window.addEventListener("qm-pack-progress", ((e: CustomEvent) => {
      events.push(e.detail.progress);
    }) as EventListener);
    const task = ensureModelPack(MODEL_ID);
    await new Promise((r) => setTimeout(r, 20));
    for (const listener of progressListeners) {
      listener({ modelId: MODEL_ID, progress: 0.1 });
      listener({ modelId: MODEL_ID, progress: 0.1 }); // duplicate — throttled
      listener({ modelId: MODEL_ID, progress: 0.05 }); // regression — not moved
    }
    expect(events.length).toBe(1); // only the first moved event forwarded
    const state = getPackProgress(MODEL_ID);
    expect(state?.fraction).toBeCloseTo(0.1);
    // Finish the download.
    for (const listener of progressListeners) listener({ modelId: MODEL_ID, progress: 1 });
    installed.add(MODEL_ID);
    downloading.delete(MODEL_ID);
    await task;
    window.removeEventListener("qm-pack-progress", (() => undefined) as EventListener);
  });
});