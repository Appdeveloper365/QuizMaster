import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  beginSharedRequest,
  clearResidentTargetModels,
  endSharedRequest,
  clearSharedEngineBroken,
  ensureSharedModels,
  getSharedEngine,
  getSharedEngineModels,
  getResidentTargetModels,
  hasActiveSharedRequests,
  hasParkedSharedEngine,
  isSharedEngineBroken,
  noteSharedEngineFailure,
  readPersistedResidentModels,
  reclaimOrphanedEngine,
  releaseSharedEngine,
  restoreResidentModel,
  setResidentTargetModels,
  sweepRetiredResidentModels,
  clearSweepFlagForTest,
} from "./webllmEngine";

function fakeEngine(overrides: Record<string, unknown> = {}) {
  return {
    reload: vi.fn(async () => {}),
    unload: vi.fn(async () => {}),
    resetChat: vi.fn(async () => {}),
    interruptGenerate: vi.fn(async () => {}),
    chat: { completions: { create: vi.fn(async () => ({})) } },
    ...overrides,
  } as any;
}

/** Force the iOS/iPadOS user agent so keep-resident paths activate. */
function useIOSUserAgent() {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  });
}

function useDesktopUserAgent() {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  });
}

describe("Shared WebLLM engine broker", () => {
  beforeEach(async () => {
    // Force the full-unload release path: jsdom's UA is a desktop Chrome UA,
    // which would otherwise park the engine on every release.
    await releaseSharedEngine(undefined, undefined, { keepResident: false });
    clearResidentTargetModels();
  });

  afterEach(async () => {
    // Drain any tracking counters leaked by a failed assertion.
    while (hasActiveSharedRequests()) endSharedRequest();
    await releaseSharedEngine(undefined, undefined, { keepResident: false });
    clearResidentTargetModels();
  });

  it("waits for active generations before reloading to a different model", async () => {
    const first = fakeEngine();
    const create = vi.fn(async () => first);
    await ensureSharedModels(["model-a"], { create });
    expect(getSharedEngine()).toBe(first);

    beginSharedRequest();
    let settled = false;
    const switching = ensureSharedModels(["model-b"], { create }).then((e) => {
      settled = true;
      return e;
    });

    // Give the broker a chance to enter its wait loop.
    await new Promise((r) => setTimeout(r, 60));
    expect(settled).toBe(false);
    expect(first.reload).not.toHaveBeenCalled();
    expect(first.unload).not.toHaveBeenCalled();

    endSharedRequest();
    await switching;
    expect(settled).toBe(true);
    expect(first.reload).toHaveBeenCalledWith(["model-b"], expect.any(Array));
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("waits briefly for an in-flight generation, then unloads the engine", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    beginSharedRequest();
    const releasing = releaseSharedEngine(50, 50);
    await new Promise((r) => setTimeout(r, 80));
    // Still draining — no teardown yet.
    expect(engine.unload).not.toHaveBeenCalled();
    expect(getSharedEngine()).toBe(engine);

    endSharedRequest();
    await releasing;
    expect(engine.unload).toHaveBeenCalledTimes(1);
    expect(getSharedEngine()).toBeNull();
  });

  it("interrupts and force-releases a stuck (zombie) generation", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    beginSharedRequest(); // never ends — simulates a wedged completion
    await releaseSharedEngine(30, 30);
    expect(engine.interruptGenerate).toHaveBeenCalled();
    expect(engine.unload).toHaveBeenCalledTimes(1);
    expect(getSharedEngine()).toBeNull();
  });

  it("remembers an engine whose unload() failed and retries it on reclaim", async () => {
    let failUnload = true;
    const engine = fakeEngine({
      unload: vi.fn(async () => {
        if (failUnload) throw new Error("gpu process wedged");
      }),
    });
    await ensureSharedModels(["model-a"], { create: async () => engine });

    await releaseSharedEngine();
    expect(getSharedEngine()).toBeNull();
    expect(engine.unload).toHaveBeenCalledTimes(1);

    // The failed teardown left the handle orphaned; the next load retries it
    // so the weights cannot linger behind the app's back.
    failUnload = false;
    await reclaimOrphanedEngine();
    expect(engine.unload).toHaveBeenCalledTimes(2);
    // Orphan cleared — a second reclaim is a no-op.
    await reclaimOrphanedEngine();
    expect(engine.unload).toHaveBeenCalledTimes(2);
  });

  it("marks the engine broken only for GPU-process failures, and clears on demand", () => {
    clearSharedEngineBroken();
    noteSharedEngineFailure(new Error("Unable to find a compatible GPU"));
    expect(isSharedEngineBroken()).toBe(true);
    clearSharedEngineBroken();
    expect(isSharedEngineBroken()).toBe(false);
    // Non-GPU errors must NOT trip the restart path.
    noteSharedEngineFailure(new Error("The model pack could not be downloaded"));
    expect(isSharedEngineBroken()).toBe(false);
    noteSharedEngineFailure("WebGPU context lost");
    expect(isSharedEngineBroken()).toBe(true);
    clearSharedEngineBroken();
  });

  it("reclaims an orphan before building a replacement engine", async () => {
    let failUnload = true;
    const stale = fakeEngine({
      unload: vi.fn(async () => {
        if (failUnload) throw new Error("gpu process wedged");
      }),
    });
    await ensureSharedModels(["model-a"], { create: async () => stale });
    await releaseSharedEngine();

    failUnload = false;
    const fresh = fakeEngine();
    const create = vi.fn(async () => fresh);
    await ensureSharedModels(["model-b"], { create });
    expect(stale.unload).toHaveBeenCalledTimes(2); // retried before create
    expect(getSharedEngine()).toBe(fresh);
  });

  it("honors a canSwap veto: keeps the resident model instead of reloading away", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    // Caller vetoed the swap (e.g. the wanted model's weights are not on
    // this device): no reload, no unload — the resident engine is returned.
    const canSwap = vi.fn(async () => false);
    const result = await ensureSharedModels(["model-b"], { create: async () => engine, canSwap });
    expect(result).toBe(engine);
    expect(canSwap).toHaveBeenCalledWith(["model-a"], ["model-b"]);
    expect(engine.reload).not.toHaveBeenCalled();
    expect(engine.unload).not.toHaveBeenCalled();
  });

  it("reloads in place when canSwap allows it", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    const canSwap = vi.fn(async () => true);
    await ensureSharedModels(["model-b"], { create: async () => engine, canSwap });
    expect(canSwap).toHaveBeenCalledWith(["model-a"], ["model-b"]);
    expect(engine.reload).toHaveBeenCalledWith(["model-b"], expect.any(Array));
  });

  it("never consults canSwap when nothing is resident or the model already matches", async () => {
    const canSwap = vi.fn(async () => false);
    const engine = fakeEngine();
    // Nothing resident: canSwap is irrelevant (create must run).
    await ensureSharedModels(["model-a"], { create: async () => engine, canSwap });
    expect(canSwap).not.toHaveBeenCalled();
    // Wanted model already resident: fast path, no veto consultation.
    await ensureSharedModels(["model-a"], { create: async () => engine, canSwap });
    expect(canSwap).not.toHaveBeenCalled();
    expect(engine.reload).not.toHaveBeenCalled();
  });
});

describe("Shared engine keep-resident (iOS permanent model)", () => {
  beforeEach(async () => {
    await releaseSharedEngine();
    clearResidentTargetModels();
    useIOSUserAgent();
  });

  afterEach(async () => {
    while (hasActiveSharedRequests()) endSharedRequest();
    // A keep-resident test may leave an engine PARKED; adopt it back and
    // unload it properly so the handle cannot leak into the next test.
    if (hasParkedSharedEngine()) {
      const models = getSharedEngineModels();
      await ensureSharedModels(models.length ? models : ["model-a"], { create: async () => fakeEngine() }).catch(() => undefined);
    }
    await releaseSharedEngine(undefined, undefined, { keepResident: false });
    clearResidentTargetModels();
    useDesktopUserAgent();
  });

  it("remembers the wanted model set as the resident target and persists it", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["gemma-4-E2B-it-q4f16_1-MLC"], { create: async () => engine });
    expect(getResidentTargetModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
    expect(readPersistedResidentModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
  });

  it("iOS release parks the engine instead of unloading it", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    await releaseSharedEngine(undefined, undefined, { keepResident: true });

    expect(engine.unload).not.toHaveBeenCalled();
    expect(engine.resetChat).toHaveBeenCalled();
    expect(getSharedEngine()).toBeNull();
    expect(getSharedEngineModels()).toEqual([]);
    expect(hasParkedSharedEngine()).toBe(true);
  });

  it("desktop release still unloads even with keepResident requested", async () => {
    useDesktopUserAgent();
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    // keepResident:false forces the full unload path on any platform.
    await releaseSharedEngine(undefined, undefined, { keepResident: false });

    expect(engine.unload).toHaveBeenCalledTimes(1);
    expect(getSharedEngine()).toBeNull();
    expect(hasParkedSharedEngine()).toBe(false);
  });

  it("re-adopts a parked engine instead of building a second one", async () => {
    const first = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => first });
    await releaseSharedEngine(undefined, undefined, { keepResident: true });

    const create = vi.fn(async () => fakeEngine());
    const adopted = await ensureSharedModels(["model-a"], { create });

    expect(adopted).toBe(first);
    expect(create).not.toHaveBeenCalled();
    expect(first.unload).not.toHaveBeenCalled();
    expect(getSharedEngineModels()).toEqual(["model-a"]);
  });

  it("drops a parked engine whose health probe fails and creates fresh", async () => {
    const dead = fakeEngine({
      resetChat: vi.fn(async () => {
        throw new Error("gpu process gone");
      }),
    });
    await ensureSharedModels(["model-a"], { create: async () => dead });
    await releaseSharedEngine(undefined, undefined, { keepResident: true });

    const fresh = fakeEngine();
    const create = vi.fn(async () => fresh);
    const result = await ensureSharedModels(["model-a"], { create });

    expect(result).toBe(fresh);
    expect(create).toHaveBeenCalledTimes(1);
    expect(dead.unload).toHaveBeenCalled(); // dropped after the failed probe
  });

  it("restoreResidentModel reloads the persisted model after a page reload", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["gemma-4-E2B-it-q4f16_1-MLC"], { create: async () => engine });
    // Simulate a page reload: the broker singleton is reset (nothing resident)
    // but localStorage still holds the resident target. Force the unload path
    // so the engine is fully released (no parked handle to re-adopt).
    await releaseSharedEngine(undefined, undefined, { keepResident: false });

    const fresh = fakeEngine();
    const create = vi.fn(async () => fresh);
    const restored = await restoreResidentModel(create);

    expect(restored).toBe(fresh);
    expect(create).toHaveBeenCalledWith(["gemma-4-E2B-it-q4f16_1-MLC"]);
    expect(getSharedEngineModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
  });

  it("restoreResidentModel is a no-op when nothing was persisted", async () => {
    // beforeEach cleared both the in-memory target and storage: restore must
    // be a no-op and must not call create.
    const create = vi.fn(async () => fakeEngine());
    const restored = await restoreResidentModel(create);
    expect(restored).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("runs the prepare stage before engine creation", async () => {
    const order: string[] = [];
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], {
      create: async () => {
        order.push("create");
        return engine;
      },
      prepare: async () => {
        order.push("prepare");
      },
    });
    expect(order).toEqual(["prepare", "create"]);
  });

  it("a concurrent loader waits for the in-flight prepare instead of racing it", async () => {
    // The mid-download crash class: Strike's restore downloads the pack while
    // Forge's precache starts its own download + engine next to it. With the
    // pack stage inside the broker's in-flight promise, the second caller must
    // reuse the first load instead of preparing/creating in parallel.
    let releasePrepare: () => void = () => undefined;
    const prepareGate = new Promise<void>((resolve) => {
      releasePrepare = resolve;
    });
    let prepareCalls = 0;
    let createCalls = 0;
    const first = ensureSharedModels(["model-a"], {
      create: async () => {
        createCalls += 1;
        return fakeEngine();
      },
      prepare: async () => {
        prepareCalls += 1;
        await prepareGate;
      },
    });
    // Give the first load a chance to enter its prepare stage.
    await new Promise((r) => setTimeout(r, 20));
    const second = ensureSharedModels(["model-a"], {
      create: async () => {
        createCalls += 1;
        return fakeEngine();
      },
      prepare: async () => {
        prepareCalls += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    // The second caller is parked on the first load's in-flight promise.
    expect(prepareCalls).toBe(1);
    expect(createCalls).toBe(0);
    releasePrepare();
    await Promise.all([first, second]);
    expect(prepareCalls).toBe(1);
    expect(createCalls).toBe(1);
  });

  it("sweepRetiredResidentModels drops a persisted Gemma 4 target (retired model)", async () => {
    // Simulate an older build having persisted the retired Gemma 4 E2B as
    // the resident model: after the sweep the restore path must fall through
    // to the current default instead of loading Gemma 4 back.
    setResidentTargetModels(["gemma-4-E2B-it-q4f16_1-MLC"]);
    expect(readPersistedResidentModels()).toEqual(["gemma-4-E2B-it-q4f16_1-MLC"]);
    // The sweep is once-per-process (like the real launch): reset the flag.
    clearSweepFlagForTest();

    sweepRetiredResidentModels();

    expect(getResidentTargetModels()).toEqual([]);
    expect(readPersistedResidentModels()).toEqual([]);
    const create = vi.fn(async () => fakeEngine());
    expect(await restoreResidentModel(create)).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it("sweepRetiredResidentModels keeps a mixed target containing the current model", async () => {
    setResidentTargetModels(["gemma-4-E2B-it-q4f16_1-MLC", "Llama-3.2-3B-Instruct-q4f16_1-MLC"]);
    clearSweepFlagForTest();
    sweepRetiredResidentModels();
    // The current model survives the sweep in both memory and storage.
    expect(readPersistedResidentModels()).toEqual(["Llama-3.2-3B-Instruct-q4f16_1-MLC"]);
    expect(getResidentTargetModels()).toContain("Llama-3.2-3B-Instruct-q4f16_1-MLC");
  });
});
