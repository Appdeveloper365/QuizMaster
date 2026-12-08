/**
 * Trivia Cache Implementation
 * Stores generated questions, question history, and research results
 */

export interface QuestionEntry {
  id?: string;
  timestamp?: number;
  modelId?: string;
  subject: string;
  difficulty: "easy" | "medium" | "hard";
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
  source?: string;
}

export interface CacheStats {
  questionsCount: number;
  historyCount: number;
  researchCount: number;
  totalKeys: number;
}

/**
 * In-memory Storage implementation.
 * Used as a safe fallback in non-browser environments (Node, vitest, SSR)
 * and handy for tests that want isolation from localStorage.
 */
export class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  // Storage requires a string index signature
  [name: string]: any;

  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

/**
 * Resolve a usable Storage: explicit argument > real localStorage (when it
 * exists and is writable) > in-memory fallback. Never throws.
 */
export function resolveDefaultStorage(): Storage {
  try {
    if (typeof localStorage !== "undefined") {
      const probe = "__quizmaster_storage_probe__";
      localStorage.setItem(probe, probe);
      localStorage.removeItem(probe);
      return localStorage;
    }
  } catch {
    // localStorage exists but is blocked (private mode, quota, sandbox)
  }
  return new MemoryStorage();
}

export class TriviaCache {
  private storage: Storage;
  private readonly QUESTIONS_KEY = "quizmaster_questions";
  private readonly HISTORY_KEY = "quizmaster_history";
  private readonly RESEARCH_KEY = "quizmaster_research";
  private readonly HISTORY_LIMIT = 2;

  constructor(storage?: Storage) {
    this.storage = storage ?? resolveDefaultStorage();
  }

  /**
   * Get all questions from cache
   */
  getAllQuestions(): QuestionEntry[] {
    const data = this.storage.getItem(this.QUESTIONS_KEY);
    if (!data) return [];
    try {
      return JSON.parse(data);
    } catch {
      return [];
    }
  }

  /**
   * Get a specific question by ID
   */
  getQuestionById(id: string): QuestionEntry | null {
    const questions = this.getAllQuestions();
    return questions.find(q => q.id === id) || null;
  }

  /**
   * Get the most recent question for a subject + difficulty
   * (the cache may hold several; the newest entry wins).
   */
  getQuestionBySubjectAndDifficulty(subject: string, difficulty: string): QuestionEntry | null {
    const questions = this.getAllQuestions();
    for (let i = questions.length - 1; i >= 0; i--) {
      const q = questions[i];
      if (q.subject === subject && q.difficulty === difficulty) return q;
    }
    return null;
  }

  /**
   * Add a question to cache.
   * The cache grows across subjects/difficulties/models; only exact
   * duplicates (identical question text for the same subject,
   * difficulty and model) are collapsed so the store can't bloat.
   */
  addQuestion(question: QuestionEntry): void {
    const questions = this.getAllQuestions();

    const filtered = questions.filter(
      q => !(q.subject === question.subject &&
             q.difficulty === question.difficulty &&
             q.modelId === question.modelId &&
             q.question === question.question)
    );

    filtered.push(question);
    this.storage.setItem(this.QUESTIONS_KEY, JSON.stringify(filtered));
  }

  /**
   * Update an existing question
   */
  updateQuestion(question: QuestionEntry): void {
    const questions = this.getAllQuestions();
    const index = questions.findIndex(q => q.id === question.id);
    
    if (index !== -1) {
      questions[index] = question;
      this.storage.setItem(this.QUESTIONS_KEY, JSON.stringify(questions));
    } else {
      this.addQuestion(question);
    }
  }

  /**
   * Remove a question from cache
   */
  removeQuestion(id: string): boolean {
    const questions = this.getAllQuestions();
    const filtered = questions.filter(q => q.id !== id);
    
    if (filtered.length !== questions.length) {
      this.storage.setItem(this.QUESTIONS_KEY, JSON.stringify(filtered));
      return true;
    }
    return false;
  }

  /**
   * Clear all questions
   */
  clearQuestions(): void {
    this.storage.removeItem(this.QUESTIONS_KEY);
  }

  /**
   * Get question history (last N questions)
   */
  getHistory(): QuestionEntry[] {
    const data = this.storage.getItem(this.HISTORY_KEY);
    if (!data) return [];
    try {
      return JSON.parse(data);
    } catch {
      return [];
    }
  }

  /**
   * Add to question history
   */
  addToHistory(question: QuestionEntry): void {
    const history = this.getHistory();
    
    // Add to beginning, limit to HISTORY_LIMIT
    const newHistory = [question, ...history].slice(0, this.HISTORY_LIMIT);
    this.storage.setItem(this.HISTORY_KEY, JSON.stringify(newHistory));
  }

  /**
   * Clear history
   */
  clearHistory(): void {
    this.storage.removeItem(this.HISTORY_KEY);
  }

  /**
   * Get research results by topic
   */
  getResearchResult(topic: string): any | null {
    const data = this.storage.getItem(this.RESEARCH_KEY);
    if (!data) return null;
    try {
      const research = JSON.parse(data);
      return research[topic] || null;
    } catch {
      return null;
    }
  }

  /**
   * Save research result
   */
  saveResearchResult(topic: string, result: any): void {
    const data = this.storage.getItem(this.RESEARCH_KEY);
    const research = data ? JSON.parse(data) : {};
    research[topic] = result;
    this.storage.setItem(this.RESEARCH_KEY, JSON.stringify(research));
  }

  /**
   * Clear research cache
   */
  clearResearch(): void {
    this.storage.removeItem(this.RESEARCH_KEY);
  }

  /**
   * Get cache statistics
   */
  getStats(): CacheStats {
    const questions = this.getAllQuestions();
    const history = this.getHistory();
    
    // Count research topics
    let researchCount = 0;
    try {
      const data = this.storage.getItem(this.RESEARCH_KEY);
      if (data) {
        const research = JSON.parse(data);
        researchCount = Object.keys(research).length;
      }
    } catch {
      // Ignore parse errors
    }

    return {
      questionsCount: questions.length,
      historyCount: history.length,
      researchCount,
      totalKeys: questions.length + history.length + researchCount
    };
  }

  /**
   * Clear entire cache
   */
  clear(): void {
    this.storage.removeItem(this.QUESTIONS_KEY);
    this.storage.removeItem(this.HISTORY_KEY);
    this.storage.removeItem(this.RESEARCH_KEY);
  }

  /**
   * Export cache data
   */
  exportCache(): string {
    const data = {
      questions: this.getAllQuestions(),
      history: this.getHistory(),
      timestamp: Date.now()
    };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Import cache data
   */
  importCache(json: string): boolean {
    try {
      const data = JSON.parse(json);
      if (data.questions) {
        this.storage.setItem(this.QUESTIONS_KEY, JSON.stringify(data.questions));
      }
      if (data.history) {
        this.storage.setItem(this.HISTORY_KEY, JSON.stringify(data.history));
      }
      return true;
    } catch {
      return false;
    }
  }
}
