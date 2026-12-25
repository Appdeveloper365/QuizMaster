import { describe, it, expect, beforeEach, vi } from "vitest";
import { IOS_TRIAL_MODEL_IDS } from "@/modules/strike/lib/modelConfig";

const WKWEBVIEW_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/**
 * The Capacitor iOS WKWebView UA has NO "Safari" token. Gating unsafe-model
 * protection on `/Safari/` allowed BrainForge to auto-download and load 3B/4B/
 * 7B/9B models inside TestFlight, killing the WebContent/GPU process.
 */
describe("Forge WebLLM iOS WKWebView model-size gating", () => {
  beforeEach(() => {
    vi.resetModules();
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
    // iOS Safari/WKWebView does not implement navigator.deviceMemory.
    Object.defineProperty(navigator, "deviceMemory", {
      configurable: true,
      value: undefined,
    });
    // Avoid kicking off real WebLLM engine creation during the unit test.
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
    localStorage.clear();
  });

  it("refuses oversized models even though the UA lacks 'Safari'", async () => {
    const { webllm, MODELS } = await import("./webllm");
    await (webllm as any).probe;

    expect(webllm.isIOS).toBe(true);
    expect(webllm.isSafari).toBe(false);
    expect(webllm.webgpu).toBe(true);

    for (const spec of MODELS) {
      // Trial models (IOS_TRIAL_MODEL_IDS) are deliberately allowed on iOS
      // despite their size — they are being validated on TestFlight hardware.
      const trial = IOS_TRIAL_MODEL_IDS.has(spec.id);
      expect(webllm.isUnsafe(spec)).toBe(!trial && spec.sizeMB > 1000);
    }
  });

  it("never queues or loads >1 GB models during iOS background precache", async () => {
    const { webllm, MODELS } = await import("./webllm");
    await webllm.startBackgroundPrecache();

    const byId = new Map(webllm.snapshot().map((s) => [s.spec.id, s]));
    for (const spec of MODELS) {
      const state = byId.get(spec.id)!;
      const trial = IOS_TRIAL_MODEL_IDS.has(spec.id);
      if (!trial && spec.sizeMB > 1000) {
        expect(state.status).toBe("unsupported");
      } else {
        expect(state.status).not.toBe("unsupported");
      }
    }

    // Manual/forced load of an oversized (non-trial) model is also refused.
    const big = MODELS.find((m) => m.sizeMB > 1000 && !IOS_TRIAL_MODEL_IDS.has(m.id))!;
    await expect(webllm.ensureModel(big.id)).rejects.toThrow(/too large for iPhone\/iPad/i);
  });
});
