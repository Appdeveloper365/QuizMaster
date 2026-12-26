// AI Model Configuration for QuizMaster
// Supports multiple providers: WebLLM (on-device), OpenRouter

/**
 * iOS/iPadOS WKWebView enforces a hard per-tab memory ceiling and silently
 * kills the page when exceeded (jetsam) — which looks like the app "falling
 * back to the home screen". Only models up to this size are safe on-device
 * there. Same limit BrainForge uses (see forge/lib/webllm.ts).
 */
export const IOS_SAFE_MODEL_MB = 1000;

/**
 * Models deliberately allowed on iOS even though they exceed
 * IOS_SAFE_MODEL_MB — being trialled on TestFlight hardware (Llama 3.2 3B,
 * ~1.1 GB of weights / ~2.26 GB of runtime VRAM). Modern iPhones (A15+, 6 GB
 * RAM) may hold it; if the OS kills the page on real devices this set is
 * where to revert the exception.
 */
export const IOS_TRIAL_MODEL_IDS = new Set<string>([
  "Llama-3.2-3B-Instruct-q4f16_1-MLC",
]);

export interface AIModel {
  id: string;
  name: string;
  provider: string;
  description: string;
  isOnline: boolean;
  maxTokens?: number;
  temperature?: number;
  /** WebLLM model id (MLC build) — only used when provider === "WebLLM". */
  webllmModelId?: string;
  /** Provider-native model slug — used for OpenRouter API calls. */
  apiModelId?: string;
  /** Approximate on-device download size in MB (WebLLM models only). */
  sizeMB?: number;
}

/** True when running on iOS/iPadOS (including iPadOS "desktop mode" Mac UA). */
export function isIOSPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) &&
      typeof navigator.maxTouchPoints === "number" &&
      navigator.maxTouchPoints > 1)
  );
}

/**
 * The app's single on-device model. Llama 3.2 3B (MLC q4f16 build) ships
 * as an App Store Background Assets pack on iOS and loads from the
 * same-origin /_ba-models/ path without ever touching HuggingFace. It is
 * above the historical iOS safety limit, so on iOS it runs as a TestFlight
 * trial (see IOS_TRIAL_MODEL_IDS).
 *
 * (Named STRIKE_* for backwards compatibility with existing imports; the
 * SageStrike module was removed — this is now the whole app's default.)
 */
export const STRIKE_DEFAULT_MODEL_ID = "Llama-3.2-3B-Instruct-q4f16_1-MLC";
export const STRIKE_IOS_MODEL_ID = "Llama-3.2-3B-Instruct-q4f16_1-MLC";

export function getStrikeDefaultModelId(): string {
  return isIOSPlatform() ? STRIKE_IOS_MODEL_ID : STRIKE_DEFAULT_MODEL_ID;
}

/**
 * Whether a WebLLM model id is safe to load on the current platform.
 * On iOS, models larger than IOS_SAFE_MODEL_MB are refused because loading
 * them gets the WKWebView process killed by the OS.
 */
export function isWebLLMModelSafeOnPlatform(
  webllmModelId: string,
  sizeMB?: number
): boolean {
  if (!isIOSPlatform()) return true;
  if (IOS_TRIAL_MODEL_IDS.has(webllmModelId)) return true;
  if (sizeMB == null) {
    // Unknown size — be conservative: only ids we know are small are allowed.
    const KNOWN_SAFE: Record<string, number> = {
      "Qwen3.5-0.8B-q4f16_1-MLC": 433,
      "Qwen3-1.7B-q4f16_1-MLC": 900,
      "Qwen2.5-0.5B-Instruct-q4f16_1-MLC": 350,
      "gemma3-1b-it-q4f16_1-MLC": 711,
      "Llama-3.2-1B-Instruct-q4f16_1-MLC": 879
    };
    return KNOWN_SAFE[webllmModelId] != null;
  }
  return sizeMB <= IOS_SAFE_MODEL_MB;
}

export const AVAILABLE_MODELS: AIModel[] = [
  {
    id: "webllm-llama32-3b",
    name: "Llama 3.2 3B (WebLLM)",
    provider: "WebLLM",
    description: "On-device AI, fully offline, private",
    isOnline: false,
    maxTokens: 2048,
    temperature: 0.7,
    webllmModelId: "Llama-3.2-3B-Instruct-q4f16_1-MLC",
    sizeMB: 2263
  },
  {
    id: "openrouter-qwen-3-5-0-8b",
    name: "Qwen 3.5 0.8B (OpenRouter)",
    provider: "OpenRouter",
    description: "Fast, lightweight cloud model",
    isOnline: true,
    maxTokens: 4096,
    temperature: 0.7,
    apiModelId: "qwen/qwen3.5-0.8b"
  },
  {
    id: "openrouter-qwen-3-5-4b",
    name: "Qwen 3.5 4B (OpenRouter)",
    provider: "OpenRouter",
    description: "Balanced performance",
    isOnline: true,
    maxTokens: 4096,
    temperature: 0.7,
    apiModelId: "qwen/qwen3.5-4b"
  },
  {
    id: "openrouter-qwen-3-5-9b",
    name: "Qwen 3.5 9B (OpenRouter)",
    provider: "OpenRouter",
    description: "Best quality, slower generation",
    isOnline: true,
    maxTokens: 4096,
    temperature: 0.7,
    apiModelId: "qwen/qwen3.5-9b"
  }
];

// Default model
export const DEFAULT_MODEL_ID = "webllm-llama32-3b";

/**
 * Default model that is safe on the current platform. On iOS the 4B default
 * (~2.5 GB) would get the WKWebView process killed by the OS, so we fall
 * back to a small cloud model there.
 */
export function getDefaultModelId(): string {
  const fallback = AVAILABLE_MODELS.find(m => m.id === DEFAULT_MODEL_ID)!;
  if (
    fallback.provider === "WebLLM" &&
    !isWebLLMModelSafeOnPlatform(fallback.webllmModelId || fallback.id, fallback.sizeMB)
  ) {
    const safe = AVAILABLE_MODELS.find(m => m.isOnline);
    if (safe) return safe.id;
  }
  return DEFAULT_MODEL_ID;
}
