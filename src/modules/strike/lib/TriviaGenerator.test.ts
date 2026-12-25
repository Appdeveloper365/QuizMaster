/**
 * Test suite for the Trivia Question Generator.
 * Runs under vitest (Node) — all storage is in-memory, no browser APIs needed.
 */

import { describe, test, expect, beforeEach } from "vitest";
import { TriviaGenerator } from "./TriviaGenerator";
import { TriviaCache, MemoryStorage } from "./triviaCache";
import { AVAILABLE_MODELS, DEFAULT_MODEL_ID } from "./modelConfig";

describe("TriviaGenerator", () => {
  let cache: TriviaCache;
  let generator: TriviaGenerator;

  beforeEach(() => {
    // In-memory storage keeps tests isolated from localStorage
    cache = new TriviaCache(new MemoryStorage());
    generator = new TriviaGenerator(cache);
  });

  test("should initialize with default model", () => {
    expect(generator.getCurrentModel().id).toBe(DEFAULT_MODEL_ID);
  });

  test("should set model correctly", () => {
    const testModel = AVAILABLE_MODELS.find(m => m.provider === "OpenRouter") || AVAILABLE_MODELS[0];
    generator.setModel(testModel.id);
    expect(generator.getCurrentModel().id).toBe(testModel.id);
  });

  test("should accept on-device MLC model ids", () => {
    generator.setModel("gemma-4-E2B-it-q4f16_1-MLC");
    const model = generator.getCurrentModel();
    expect(model.id).toBe("gemma-4-E2B-it-q4f16_1-MLC");
    expect(model.provider).toBe("WebLLM");
    expect(model.webllmModelId).toBe("gemma-4-E2B-it-q4f16_1-MLC");
  });

  test("should ignore unknown model ids", () => {
    const before = generator.getCurrentModel().id;
    generator.setModel("totally-not-a-model");
    expect(generator.getCurrentModel().id).toBe(before);
  });

  test("should generate question with caching", async () => {
    const question = await generator.generateQuestion("Science", "easy");

    expect(question).toBeDefined();
    expect(question.subject).toBe("Science");
    expect(question.difficulty).toBe("easy");
    expect(question.id).toBeTruthy();
    expect(question.options).toHaveLength(4);
    expect(question.correctAnswer).toBeTruthy();
    expect(question.explanation).toBeTruthy();
    // Provider unavailable in tests -> honest mock fallback
    expect(question.source).toMatch(/Mock fallback/);
  });

  test("should return cached question on repeat request", async () => {
    const question1 = await generator.generateQuestion("History", "medium");
    const question2 = await generator.generateQuestion("History", "medium");
    expect(question2.id).toBe(question1.id);
  });

  test("useCache:false should bypass the cache", async () => {
    await generator.generateQuestion("Geography", "hard");
    const fresh = await generator.generateQuestion("Geography", "hard", undefined, { useCache: false });
    expect(fresh.id).toBeTruthy();
    // Still cached afterwards
    const cached = await generator.generateQuestion("Geography", "hard");
    expect(cached.id).toBe(fresh.id);
  });

  test("should record history (last 2 questions)", async () => {
    await generator.generateQuestion("Math", "easy");
    await generator.generateQuestion("Music", "medium");
    await generator.generateQuestion("Art", "hard");

    const history = generator.getHistory();
    expect(history).toHaveLength(2);
    expect(history[0].subject).toBe("Art"); // newest first
    expect(history[1].subject).toBe("Music");
  });

  test("should export questions to JSON", async () => {
    await generator.generateQuestion("Science", "easy");
    const json = generator.exportQuestions("json");
    const parsed = JSON.parse(json);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].subject).toBe("Science");
    expect(parsed[0].question).toBeTruthy();
  });

  test("should export questions to RFC-4180 CSV", async () => {
    await generator.generateQuestion("Science", "easy");
    const csv = generator.exportQuestions("csv");
    const lines = csv.split("\n");
    expect(lines[0]).toBe("ID,Timestamp,Model,Subject,Difficulty,Question,Options,Correct,Explanation,Source");
    expect(lines.length).toBe(2);
    // Every field is quoted and inner quotes are doubled
    expect(lines[1]).toContain('"Science"');
    expect(lines[1]).not.toMatch(/\\"/);
  });

  test("should not crash exporting an empty cache", () => {
    expect(generator.exportQuestions("csv")).toBe("ID,Timestamp,Model,Subject,Difficulty,Question,Options,Correct,Explanation,Source");
    expect(generator.exportQuestions("json")).toBe("[]");
  });

  test("should clear cache", async () => {
    await generator.generateQuestion("Science", "easy");
    expect(generator.getCachedQuestions().length).toBe(1);
    generator.clearCache();
    expect(generator.getCachedQuestions().length).toBe(0);
  });
});

describe("TriviaCache", () => {
  let cache: TriviaCache;

  beforeEach(() => {
    cache = new TriviaCache(new MemoryStorage());
  });

  test("works without any storage argument (Node fallback)", () => {
    const c = new TriviaCache(); // must not throw under Node
    expect(c.getAllQuestions()).toEqual([]);
  });

  test("grows across subjects instead of collapsing per-combination", () => {
    const base = {
      question: "Q?", options: ["a", "b", "c", "d"],
      correctAnswer: "a", explanation: "Because"
    };
    cache.addQuestion({ ...base, subject: "A", difficulty: "easy", modelId: "m1" } as any);
    cache.addQuestion({ ...base, subject: "B", difficulty: "easy", modelId: "m1" } as any);
    cache.addQuestion({ ...base, subject: "A", difficulty: "hard", modelId: "m1" } as any);
    expect(cache.getAllQuestions()).toHaveLength(3);
  });

  test("collapses exact duplicates", () => {
    const q = {
      subject: "A", difficulty: "easy", modelId: "m1",
      question: "Same?", options: ["a", "b", "c", "d"],
      correctAnswer: "a", explanation: "Because"
    };
    cache.addQuestion(q as any);
    cache.addQuestion({ ...q } as any);
    expect(cache.getAllQuestions()).toHaveLength(1);
  });

  test("getQuestionBySubjectAndDifficulty returns the newest entry", () => {
    cache.addQuestion({ subject: "A", difficulty: "easy", modelId: "m1", question: "old", options: [], correctAnswer: "", explanation: "" } as any);
    cache.addQuestion({ subject: "A", difficulty: "easy", modelId: "m1", question: "new", options: [], correctAnswer: "", explanation: "" } as any);
    expect(cache.getQuestionBySubjectAndDifficulty("A", "easy")?.question).toBe("new");
  });

  test("research results round-trip", () => {
    cache.saveResearchResult("space", { facts: 42 });
    expect(cache.getResearchResult("space")).toEqual({ facts: 42 });
    expect(cache.getStats().researchCount).toBe(1);
  });

  test("export/import cache round-trip", () => {
    cache.addQuestion({ subject: "A", difficulty: "easy", modelId: "m1", question: "Q?", options: [], correctAnswer: "", explanation: "" } as any);
    const exported = cache.exportCache();
    const fresh = new TriviaCache(new MemoryStorage());
    expect(fresh.importCache(exported)).toBe(true);
    expect(fresh.getAllQuestions()).toHaveLength(1);
  });
});
