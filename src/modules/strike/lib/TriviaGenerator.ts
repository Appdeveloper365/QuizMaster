import { AVAILABLE_MODELS, AIModel, getDefaultModelId, isWebLLMModelSafeOnPlatform, IOS_SAFE_MODEL_MB } from "./modelConfig";
// Model sizes for the iOS safety gate (same JSON the model picker uses).
import localAIModelsData from "./localAIModels.json";
import { TriviaCache, QuestionEntry } from "./triviaCache";

interface GeneratedQuestion extends QuestionEntry {
  id: string;
  timestamp: number;
  modelId: string;
}

export interface GenerateOptions {
  /** When false, always call the model instead of returning the cached question. Default: true. */
  useCache?: boolean;
  /** OpenRouter API key (Bearer token). Prefer setApiKey() over passing it here. */
  apiKey?: string;
}

/** RFC-4180 CSV field: always quoted, inner quotes doubled. */
function csvField(value: unknown): string {
  return `"${String(value ?? "").replace(/"/g, '""')}"`;
}

export class TriviaGenerator {
  private cache: TriviaCache;
  private currentModel: AIModel;
  private apiKey?: string;

  // Lazily-created shared WebLLM engine (one engine, multiple models loaded on demand)
  private webllmEngine: any = null;

  constructor(cache?: TriviaCache, options?: { apiKey?: string }) {
    this.cache = cache || new TriviaCache();
    this.currentModel = AVAILABLE_MODELS.find(m => m.id === getDefaultModelId()) || AVAILABLE_MODELS[0];
    this.apiKey = options?.apiKey;
  }

  /** Set the API key used for OpenRouter requests. */
  setApiKey(apiKey: string): void {
    this.apiKey = apiKey;
  }

  /**
   * Set the AI model to use for question generation.
   * Accepts ids from AVAILABLE_MODELS as well as any on-device MLC build
   * id (e.g. "Qwen3.5-4B-q4f16_1-MLC" from localAIModels.json), which is
   * turned into an ad-hoc WebLLM model entry.
   */
  setModel(modelId: string): void {
    const model = AVAILABLE_MODELS.find(m => m.id === modelId);
    if (model) {
      this.currentModel = model;
      return;
    }
    if (modelId.endsWith("-MLC")) {
      this.currentModel = {
        id: modelId,
        name: modelId,
        provider: "WebLLM",
        description: "On-device WebLLM model",
        isOnline: false,
        webllmModelId: modelId
      };
      return;
    }
    console.warn(`[TriviaGenerator] Unknown model id "${modelId}" — keeping current model`);
  }

  /**
   * Get the current model
   */
  getCurrentModel(): AIModel {
    return this.currentModel;
  }

  /**
   * Generate a trivia question using the selected AI model.
   * Results are cached and added to the "last 2 questions" history.
   */
  async generateQuestion(
    subject: string,
    difficulty: "easy" | "medium" | "hard" = "medium",
    modelOverride?: AIModel,
    options: GenerateOptions = {}
  ): Promise<GeneratedQuestion> {
    const { useCache = true } = options;
    const model = modelOverride || this.currentModel;

    // Check cache first (unless the caller explicitly wants a fresh question)
    if (useCache) {
      const cached = this.cache.getQuestionBySubjectAndDifficulty(subject, difficulty);
      if (cached) {
        return {
          ...cached,
          id: cached.id || crypto.randomUUID(),
          timestamp: Date.now(),
          modelId: model.id
        };
      }
    }

    // Generate prompt based on model type
    const prompt = this.buildGenerationPrompt(subject, difficulty);

    // Generate question using AI, falling back to a clearly-labelled mock
    // question when the provider is unavailable (offline, missing key, etc.)
    // On iOS, an oversize WebLLM model would get the whole page killed by the
    // OS, so refuse it up front and fall back instead.
    if (
      model.provider === "WebLLM" &&
      !isWebLLMModelSafeOnPlatform(
        model.webllmModelId || model.id,
        model.sizeMB ?? (localAIModelsData.models as any[]).find((m: any) => m.id === (model.webllmModelId || model.id))?.sizeMB
      )
    ) {
      throw new Error(
        `Model "${model.id}" is too large for iOS (limit ${IOS_SAFE_MODEL_MB} MB) — ` +
        `pick a smaller on-device model or a cloud model.`
      );
    }
    let answer: string;
    try {
      if (model.provider === "WebLLM") {
        answer = await this.generateWithWebLLM(prompt, model);
      } else if (model.provider === "OpenRouter") {
        answer = await this.generateWithOpenRouter(prompt, model);
      } else if (model.provider === "Puter") {
        answer = await this.generateWithPuter(prompt, model);
      } else {
        throw new Error(`Unsupported provider: ${model.provider}`);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[TriviaGenerator] ${model.provider} generation failed — using mock fallback: ${reason}`);
      answer = this.mockQuestion(model, subject, difficulty, reason);
    }

    // Parse the response
    const questionData = this.parseQuestionResponse(answer);

    // Cache the result and record it in history
    const questionEntry: GeneratedQuestion = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      modelId: model.id,
      subject,
      difficulty,
      question: questionData.question,
      options: questionData.options,
      correctAnswer: questionData.correctAnswer,
      explanation: questionData.explanation,
      source: questionData.source || "AI Generated"
    };

    this.cache.addQuestion(questionEntry);
    this.cache.addToHistory(questionEntry);
    return questionEntry;
  }

  /**
   * Build the prompt for question generation
   */
  private buildGenerationPrompt(subject: string, difficulty: string): string {
    const difficultyLevel = {
      easy: "beginner level",
      medium: "intermediate level",
      hard: "advanced level"
    }[difficulty] || "intermediate level";

    return `Generate a ${difficultyLevel} trivia question about ${subject}.

Format the response as a JSON object with the following structure:
{
  "question": "The question text",
  "options": ["Option A", "Option B", "Option C", "Option D"],
  "correctAnswer": "The correct option",
  "explanation": "Brief explanation of the answer",
  "source": "Reference source (optional)"
}

Requirements:
- The question should be clear and unambiguous
- All options should be plausible
- Only one option should be correct
- The explanation should be informative but concise`;
  }

  /**
   * Extract a JSON object from a model response.
   * Handles raw JSON, ```json fenced blocks, and JSON embedded in prose.
   */
  private extractJson(response: string): string | null {
    const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1] : response;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return candidate.slice(start, end + 1);
    }
    return null;
  }

  /**
   * Parse the AI response into question data
   */
  private parseQuestionResponse(response: string): {
    question: string;
    options: string[];
    correctAnswer: string;
    explanation: string;
    source?: string;
  } {
    // Try to parse as JSON (possibly fenced or embedded in prose)
    const jsonText = this.extractJson(response);
    if (jsonText) {
      try {
        const json = JSON.parse(jsonText);
        if (json.question) {
          return {
            question: String(json.question),
            options: Array.isArray(json.options) && json.options.length === 4
              ? json.options.map(String)
              : ["Option A", "Option B", "Option C", "Option D"],
            correctAnswer: String(json.correctAnswer ?? "Option A"),
            explanation: String(json.explanation ?? "No explanation available"),
            source: json.source ? String(json.source) : undefined
          };
        }
      } catch {
        // fall through to regex parsing
      }
    }

    // If not JSON, try to extract information using regex
    const questionMatch = response.match(/question["\s:]+(.+?)(?=options|\n|$)/i);
    const optionsMatch = response.match(/options["\s:]+\[(.*?)\]/is);
    const correctMatch = response.match(/correctAnswer["\s:]+["'](.+?)["']/i);
    const explanationMatch = response.match(/explanation["\s:]+(.+?)(?=source|\n|$)/is);

    return {
      question: questionMatch ? questionMatch[1].trim() : "Question not available",
      options: optionsMatch ? this.parseOptions(optionsMatch[1]) : ["Option A", "Option B", "Option C", "Option D"],
      correctAnswer: correctMatch ? correctMatch[1] : "Option A",
      explanation: explanationMatch ? explanationMatch[1].trim() : "No explanation available"
    };
  }

  /**
   * Parse options from the response
   */
  private parseOptions(optionsString: string): string[] {
    // Try to extract quoted strings
    const matches = optionsString.match(/["'](.+?)["']/g);
    if (matches) {
      return matches.map(m => m.slice(1, -1));
    }
    // Fallback: split by common separators
    return optionsString.split(/[,;]/).map(s => s.trim()).filter(Boolean).slice(0, 4);
  }

  /**
   * Generate question using WebLLM (on-device, via @mlc-ai/web-llm).
   * Throws a descriptive error when the library or WebGPU is unavailable;
   * the caller decides how to fall back.
   */
  private async generateWithWebLLM(prompt: string, model: AIModel): Promise<string> {
    const specifier = "@mlc-ai/web-llm";
    let mod: any;
    try {
      mod = await import(specifier);
    } catch {
      throw new Error(
        `${specifier} is not installed in this project. Run "npm install @mlc-ai/web-llm" ` +
        `or pick an OpenRouter/Puter model.`
      );
    }

    const webllmModelId = model.webllmModelId || model.id;
    if (!this.webllmEngine) {
      this.webllmEngine = await mod.CreateMLCEngine(webllmModelId, {
        initProgressCallback: (report: { progress: number; text: string }) => {
          console.info(`[WebLLM] ${(report.progress * 100).toFixed(0)}% — ${report.text}`);
        }
      });
    }

    const completion = await this.webllmEngine.chat.completions.create({
      messages: [
        { role: "user", content: prompt }
      ],
      temperature: model.temperature ?? 0.7,
      max_tokens: model.maxTokens ?? 1024,
      stream: false
    });

    const content = completion?.choices?.[0]?.message?.content;
    if (!content) throw new Error("WebLLM returned an empty response");
    return content;
  }

  /**
   * Generate question using the OpenRouter chat completions API.
   * Requires an API key (setApiKey or GenerateOptions.apiKey).
   */
  private async generateWithOpenRouter(prompt: string, model: AIModel): Promise<string> {
    if (!this.apiKey) {
      throw new Error("No OpenRouter API key configured — call generator.setApiKey(...) first");
    }

    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        model: model.apiModelId || model.id,
        messages: [{ role: "user", content: prompt }],
        max_tokens: model.maxTokens ?? 1024,
        temperature: model.temperature ?? 0.7
      })
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`OpenRouter error ${res.status}: ${body.slice(0, 200)}`);
    }

    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error("OpenRouter returned an empty response");
    return content;
  }

  /**
   * Generate question using Puter.js (window.puter.ai.chat).
   * Requires puter.js to be loaded on the page.
   */
  private async generateWithPuter(prompt: string, model: AIModel): Promise<string> {
    const puter = (globalThis as any).puter;
    if (!puter?.ai?.chat) {
      throw new Error("Puter.js is not loaded — add <script src=\"https://js.puter.com/v2/\"></script> to the page");
    }

    const response = await puter.ai.chat(prompt, { model: model.apiModelId });
    const content = typeof response === "string" ? response : response?.text;
    if (!content) throw new Error("Puter returned an empty response");
    return content;
  }

  /**
   * Clearly-labelled offline fallback so the UI keeps working without a
   * provider. The `source` field records exactly why the mock was used.
   */
  private mockQuestion(model: AIModel, subject: string, difficulty: string, reason?: string): string {
    return JSON.stringify({
      question: `Sample ${difficulty} question about ${subject} (offline mock)`,
      options: [
        `Primary concept of ${subject}`,
        `Unrelated fact about ${subject}`,
        `Common misconception about ${subject}`,
        `Minor detail of ${subject}`
      ],
      correctAnswer: `Primary concept of ${subject}`,
      explanation: "This placeholder was generated locally because the selected AI provider was unavailable.",
      source: `Mock fallback — ${model.provider} unavailable${reason ? `: ${reason}` : ""}`
    });
  }

  /**
   * Get all cached questions
   */
  getCachedQuestions(): QuestionEntry[] {
    return this.cache.getAllQuestions();
  }

  /**
   * Get the question history (last N generated questions)
   */
  getHistory(): QuestionEntry[] {
    return this.cache.getHistory();
  }

  /**
   * Export questions to JSON for download
   */
  exportQuestions(format: "json" | "csv" = "json"): string {
    const questions = this.cache.getAllQuestions();

    if (format === "json") {
      return JSON.stringify(questions, null, 2);
    } else if (format === "csv") {
      const headers = ["ID", "Timestamp", "Model", "Subject", "Difficulty", "Question", "Options", "Correct", "Explanation", "Source"];
      const rows = questions.map(q => [
        csvField(q.id),
        csvField(q.timestamp),
        csvField(q.modelId),
        csvField(q.subject),
        csvField(q.difficulty),
        csvField(q.question),
        csvField(JSON.stringify(q.options ?? [])),
        csvField(q.correctAnswer),
        csvField(q.explanation),
        csvField(q.source)
      ].join(","));

      return [headers.join(","), ...rows].join("\n");
    }

    return "";
  }

  /**
   * Download questions file
   */
  downloadQuestions(filename: string = "trivia-questions", format: "json" | "csv" = "json"): void {
    const content = this.exportQuestions(format);
    const blob = new Blob([content], { type: format === "json" ? "application/json" : "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${filename}.${format === "json" ? "json" : "csv"}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * Clear the cache
   */
  clearCache(): void {
    this.cache.clear();
  }
}
