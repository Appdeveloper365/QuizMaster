import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  beginSharedRequest,
  endSharedRequest,
  ensureSharedModels,
  getSharedEngine,
  hasActiveSharedRequests,
  releaseSharedEngine,
} from "./webllmEngine";

function fakeEngine() {
  return {
    reload: vi.fn(async () => {}),
    unload: vi.fn(async () => {}),
    resetChat: vi.fn(async () => {}),
    chat: { completions: { create: vi.fn(async () => ({})) } },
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

  it("never unloads a live engine when a release is requested mid-generation", async () => {
    const engine = fakeEngine();
    await ensureSharedModels(["model-a"], { create: async () => engine });

    beginSharedRequest();
    await releaseSharedEngine();
    expect(engine.unload).not.toHaveBeenCalled();
    expect(getSharedEngine()).toBe(engine);
  });
});
