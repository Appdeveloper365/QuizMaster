// AI Model Configuration for QuizMaster
// Supports multiple providers: WebLLM (on-device), OpenRouter, Puter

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
  /** Provider-native model slug — used for OpenRouter / Puter API calls. */
  apiModelId?: string;
}

export const AVAILABLE_MODELS: AIModel[] = [
  {
    id: "webllm-qwen-3-5-4b",
    name: "Qwen 3.5 4B (WebLLM)",
    provider: "WebLLM",
    description: "On-device AI, fully offline, private",
    isOnline: false,
    maxTokens: 2048,
    temperature: 0.7,
    webllmModelId: "Qwen3.5-4B-q4f16_1-MLC"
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
  },
  {
    id: "puter-qwen-3-5-4b",
    name: "Qwen 3.5 4B (Puter)",
    provider: "Puter",
    description: "Puter cloud AI",
    isOnline: true,
    maxTokens: 4096,
    temperature: 0.7,
    apiModelId: "qwen/qwen3.5-4b"
  }
];

// Default model
export const DEFAULT_MODEL_ID = "webllm-qwen-3-5-4b";
