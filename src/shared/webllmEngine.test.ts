import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  beginSharedRequest,
  endSharedRequest,
  clearSharedEngineBroken,
  ensureSharedModels,
  getSharedEngine,
  hasActiveSharedRequests,
  isSharedEngineBroken,
  noteSharedEngineFailure,
  reclaimOrphanedEngine,
  releaseSharedEngine,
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

describe("Shared WebLLM engine broker", () => {
  beforeEach(async () => {
    await releaseSharedEngine();
  });

  afterEach(async () => {
    // Drain any tracking counters leaked by a failed assertion.
    while (hasActiveSharedRequests()) endSharedRequest();
    await releaseSharedEngine();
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
