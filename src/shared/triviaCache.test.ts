import { describe, expect, it, beforeEach } from "vitest";
import { deleteTriviaCache, formatCacheSize, refreshMemory } from "./triviaCache";

describe("trivia cache deleter", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("removes all persisted trivia keys and reports freed bytes", () => {
    localStorage.setItem("sagestrike.askedPrompts.v1", JSON.stringify(["a", "b"]));
    localStorage.setItem("sagestrike.questionFacts.v1", JSON.stringify([{ subject: "x", key: "y", at: 1 }]));
    localStorage.setItem("sagestrike.questionHistory.v1", "[]");
    localStorage.setItem("bf_knowledge_v2", JSON.stringify({ volcanoes: { at: 1, k: { topic: "volcanoes" } } }));
    // Unrelated keys must survive.
    localStorage.setItem("sagestrike.profile.v1", JSON.stringify({ xp: 5 }));

    const report = deleteTriviaCache();

    expect(report.keysRemoved).toBe(4);
    expect(report.bytesFreed).toBeGreaterThan(0);
    expect(localStorage.getItem("sagestrike.askedPrompts.v1")).toBeNull();
    expect(localStorage.getItem("sagestrike.questionFacts.v1")).toBeNull();
    expect(localStorage.getItem("sagestrike.questionHistory.v1")).toBeNull();
    expect(localStorage.getItem("bf_knowledge_v2")).toBeNull();
    expect(localStorage.getItem("sagestrike.profile.v1")).not.toBeNull();
  });

  it("reports zero keys when the cache was already empty", () => {
    const report = deleteTriviaCache();
    expect(report.keysRemoved).toBe(0);
    expect(report.bytesFreed).toBe(0);
  });

  it("refreshMemory resets in-memory caches but keeps persisted memory", () => {
    localStorage.setItem("sagestrike.askedPrompts.v1", JSON.stringify(["a"]));
    localStorage.setItem("bf_knowledge_v2", JSON.stringify({ volcanoes: { at: 1, k: { topic: "volcanoes" } } }));

    const report = refreshMemory();

    expect(report.cleared).toEqual(expect.arrayContaining(["knowledge", "research", "embeddings", "question buffer"]));
    // Persisted dedup/history memory is untouched.
    expect(localStorage.getItem("sagestrike.askedPrompts.v1")).not.toBeNull();
    expect(localStorage.getItem("bf_knowledge_v2")).not.toBeNull();
  });

  it("formats sizes readably", () => {
    expect(formatCacheSize(512)).toBe("512 B");
    expect(formatCacheSize(2048)).toBe("2.0 KB");
    expect(formatCacheSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});