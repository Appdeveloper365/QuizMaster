import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const WKWEBVIEW_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/**
 * Module-switch engine churn: SageStrike and BrainForge share ONE engine.
 * When the user switches modules, the arriving module must ADOPT the
 * resident model when it offers it — an in-place reload() churns ~1 GB of
 * weights through the GPU on every switch (the lag + iOS GPU-process kills
 * the shared broker was built to avoid).
 *
 * NOTE: the shared broker is a module-level singleton, so vi.resetModules()
 * (which would give the test a SECOND broker instance) must not be used
 * here — the broker is imported once, statically, and reset via
 * releaseSharedEngine() in beforeEach.
 */

function fakeEngineInstance() {
  return {
    reload: vi.fn(async () => {}),
    unload: vi.fn(async () => {}),
    resetChat: vi.fn(async () => {}),
    interruptGenerate: vi.fn(async () => {}),
    chat: { completions: { create: vi.fn(async () => ({})) } },
  } as any;
}

// The real @mlc-ai/web-llm package needs a browser (indexedDB/WebGPU). The
// adoption logic under test never builds an engine itself — it only inspects
// the shared broker — so stub the library. CreateMLCEngine returns a fake
// engine so the non-adoption path (genuine model switch) can be exercised
// without a GPU.
vi.mock("@mlc-ai/web-llm", () => ({
  prebuiltAppConfig: { model_list: [] },
  CreateMLCEngine: vi.fn(async () => fakeEngineInstance()),
  hasModelInCache: vi.fn(async () => false),
}));

// jsdom has no Background Assets bridge: on iOS the native plugin reports
// installed packs. Pretend every pack IS installed so the adoption path
// (which verifies loadability on iOS) can run.
vi.mock("@/shared/backgroundAssets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/backgroundAssets")>();
  return {
    ...actual,
    isPackInstalled: vi.fn(async () => true),
  };
});

import {
  ensureSharedModels,
  getSharedEngine,
  getSharedEngineModels,
  releaseSharedEngine,
} from "@/shared/webllmEngine";

describe("Forge ensureModel adopts the shared engine instead of reloading", () => {
  let webllm: any;

  beforeEach(async () => {
    localStorage.clear();
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: WKWEBVIEW_UA,
    });
    Object.defineProperty(navigator, "maxTouchPoints", {
      configurable: true,
      value: 5,
    });
    Object.defineProperty(navigator, "gpu", {
      configurable: true,
      value: { requestAdapter: async () => ({}) },
    });
    Object.defineProperty(navigator, "deviceMemory", {
      configurable: true,
      value: undefined,
    });
    // Data Saver on: background precache queues nothing, so only the code
    // under test touches the shared engine.
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    // Force the full-unload release path (jsdom's UA is desktop Chrome, which
    // would otherwise park the engine on every release).
    await releaseSharedEngine(undefined, undefined, { keepResident: false });
    ({ webllm } = await import("./webllm"));
    await webllm.probe;
  });

  afterEach(async () => {
    await releaseSharedEngine(undefined, undefined, { keepResident: false });
  });

  it("adopts a resident model BrainForge offers without reloading the GPU", async () => {
    // SageStrike loaded Gemma 4 E2B into the shared engine.
    const resident = fakeEngineInstance();
    await ensureSharedModels(["gemma-4-E2B-it-q4f16_1-MLC"], { create: async () => resident });

    // BrainForge's saved default on iOS is the SAME model — ensureModel must
    // be a no-op: no reload, no unload, engine untouched.
    await webllm.ensureModel("gemma-4-E2B-it-q4f16_1-MLC");
    expect(resident.reload).not.toHaveBeenCalled();
    expect(resident.unload).not.toHaveBeenCalled();
    expect(getSharedEngine()).toBe(resident);
    expect(getSharedEngineModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
    expect(webllm.readyModelId).toBe("gemma-4-E2B-it-q4f16_1-MLC");
  });

  it("adopts a DIFFERENT resident model BrainForge also offers, no reload", async () => {
    // SageStrike loaded the small Gemma 3 1B; BrainForge's user saved Gemma 4.
    // (activeId is reset first: the manager singleton survives releaseShared
    // Engine() between tests, mirroring a fresh module mount in the app.)
    webllm.activeId = null;
    const resident = fakeEngineInstance();
    await ensureSharedModels(["gemma3-1b-it-q4f16_1-MLC"], { create: async () => resident });

    await webllm.ensureModel("gemma-4-E2B-it-q4f16_1-MLC");
    // Zero GPU churn: the resident model stays, forge adopts it.
    expect(resident.reload).not.toHaveBeenCalled();
    expect(resident.unload).not.toHaveBeenCalled();
    expect(getSharedEngineModels()).toEqual(["gemma3-1b-it-q4f16_1-MLC"]);
    const adopted = webllm.snapshot().find((s: any) => s.spec.id === "gemma3-1b-it-q4f16_1-MLC");
    expect(adopted?.status).toBe("ready");
    expect(adopted?.detail).toContain("shared with the other module");
  });

  it("explicit user picks bypass adoption and reload to the chosen model", async () => {
    // The user picked Gemma 4 E2B in Settings while Gemma 3 1B is resident:
    // the explicit choice must win — adoption is only for automatic paths.
    // (Gemma 4 is an iOS trial model, so the size guard allows it here.)
    webllm.activeId = null;
    const resident = fakeEngineInstance();
    await ensureSharedModels(["gemma3-1b-it-q4f16_1-MLC"], { create: async () => resident });

    await webllm.ensureModel("gemma-4-E2B-it-q4f16_1-MLC", { explicit: true });
    expect(resident.reload).toHaveBeenCalledWith(["gemma-4-E2B-it-q4f16_1-MLC"], expect.any(Array));
    expect(getSharedEngineModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
  });

  it("still reloads when the resident model is NOT one BrainForge offers", async () => {
    // Some model outside forge's MODELS list is resident (e.g. an exotic
    // build): forge cannot chat with it, so a reload to the wanted model
    // is the correct behavior — on the SAME engine handle.
    webllm.activeId = null;
    const resident = fakeEngineInstance();
    await ensureSharedModels(["Some-Other-Model-q4f16_1-MLC"], { create: async () => resident });
    const held = getSharedEngine();

    await webllm.ensureModel("gemma-4-E2B-it-q4f16_1-MLC");
    expect((held as any).reload).toHaveBeenCalledWith(["gemma-4-E2B-it-q4f16_1-MLC"], expect.any(Array));
    expect(getSharedEngineModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
  });
});