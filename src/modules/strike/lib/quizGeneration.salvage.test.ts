import { describe, it, expect } from "vitest";
import { parseSingleQuestion, salvageQuestionJson, QualityCheckError } from "./quizGeneration";
import type { InternetResearch } from "./internetResearch";

/**
 * BrainForge-style leniency: small models emit near-valid JSON (smart quotes,
 * trailing commas, stop-sequence-truncated braces, letter/1-based answers).
 * Salvage those BEFORE burning a 20–30s regeneration retry on a question that
 * is actually fine.
 */
const research: InternetResearch = {
  subject: "Photosynthesis",
  sources: [],
  passages: [
    {
      title: "Photosynthesis",
      url: "https://example.com/phot",
      text: "Photosynthesis occurs inside the chloroplasts of plant cells. Chlorophyll absorbs sunlight and uses that light energy to convert carbon dioxide and water into glucose and oxygen.",
    },
  ],
  relatedTerms: [],
  context: "Photosynthesis occurs inside the chloroplasts of plant cells. Chlorophyll absorbs sunlight.",
};

function validFields(prompt: string, correct: string) {
  return {
    prompt,
    options: [correct, "A different plausible idea", "Another reasonable guess", "A fourth competing view"],
    answer: 0,
    hint: "A conceptual nudge here.",
    explanation: "The correct option is right because it matches the passage.",
  };
}

describe("salvageQuestionJson: lenient repairs", () => {
  it("parses a stop-sequence-truncated object (missing final brace)", () => {
    const text = JSON.stringify(validFields("What role does chlorophyll play in photosynthesis?", "It captures light energy.")).slice(0, -1);
    expect(() => JSON.parse(text)).toThrow();
    expect(salvageQuestionJson(text)).toBeTruthy();
  });

  it("repairs smart quotes", () => {
    const text = `{“prompt”: “Which gas is released during photosynthesis?”, “options”: [“Oxygen gas”, “Nitrogen gas”, “Methane gas”, “Carbon dioxide gas”], “answer”: 0, “hint”: “It is the gas animals need to breathe.”, “explanation”: “Photosynthesis converts carbon dioxide and water into glucose and oxygen.”}`;
    const parsed = salvageQuestionJson(text) as { prompt: string };
    expect(parsed.prompt).toBe("Which gas is released during photosynthesis?");
  });

  it("repairs a trailing comma before the closing brace", () => {
    const text = JSON.stringify(validFields("Why is chlorophyll essential for photosynthesis?", "It captures light energy."))
      .replace("}$", ",}");
    expect(salvageQuestionJson(text)).toBeTruthy();
  });

  it("slices the object out of stray wrapper text", () => {
    const text = `Here is the question:\n${JSON.stringify(validFields("Where in the plant cell does photosynthesis occur?", "Inside the chloroplast's membranes."))}\nHope that helps!`;
    expect(salvageQuestionJson(text)).toBeTruthy();
  });

  it("returns null when there is no salvageable object", () => {
    expect(salvageQuestionJson("The model rambled and never produced braces.")).toBeNull();
  });
});

describe("parseSingleQuestion: salvage + answer tolerance", () => {
  it("accepts a truncated-JSON question instead of failing the retry", () => {
    const text = JSON.stringify(validFields("What role does chlorophyll play in photosynthesis?", "It captures light energy.")).slice(0, -1);
    const parsed = parseSingleQuestion(text, "Photosynthesis", 2, research, []);
    expect(parsed.prompt).toBe("What role does chlorophyll play in photosynthesis?");
  });

  it("accepts a letter answer (\"B\") by mapping it to index 1", () => {
    const fields = validFields("Which gas is released during photosynthesis?", "Oxygen gas");
    const text = JSON.stringify({ ...fields, answer: "B", options: ["Nitrogen gas", "Oxygen gas", "Methane gas", "Carbon dioxide gas"] });
    const parsed = parseSingleQuestion(text, "Photosynthesis", 2, research, []);
    expect(parsed.options[parsed.answer]).toBe("Oxygen gas");
    expect(parsed.answer).toBe(1);
  });

  it("accepts a 1-based answer index", () => {
    const fields = validFields("Which gas is released during photosynthesis?", "Oxygen gas");
    const text = JSON.stringify({ ...fields, answer: 2, options: ["Nitrogen gas", "Methane gas", "Oxygen gas", "Carbon dioxide gas"] });
    const parsed = parseSingleQuestion(text, "Photosynthesis", 2, research, []);
    expect(parsed.options[parsed.answer]).toBe("Oxygen gas");
  });

  it("accepts the option text as the answer", () => {
    const fields = validFields("Which gas is released during photosynthesis?", "Oxygen gas");
    const text = JSON.stringify({ ...fields, answer: "oxygen gas" });
    const parsed = parseSingleQuestion(text, "Photosynthesis", 2, research, []);
    expect(parsed.answer).toBe(0);
  });

  it("still rejects a genuinely unresolvable answer", () => {
    const fields = validFields("Which gas is released during photosynthesis?", "Oxygen gas");
    const text = JSON.stringify({ ...fields, answer: "sometimes" });
    expect(() => parseSingleQuestion(text, "Photosynthesis", 2, research, [])).toThrow(QualityCheckError);
  });
});