/* "The topic is a lens, not the answer" guard.
 *
 * A quiz about "Photosynthesis" should test the ideas behind it — mechanisms,
 * people, history, consequences, debates, ethics, the general idea — not the
 * typed word itself. Definition-style questions ("What is photosynthesis?",
 * "What does X mean?", spelling / pronunciation / etymology questions) are
 * rejected here so both QuizMaster modules share one rule set.
 */

/** Lowercase, strip accents and punctuation so shape comparisons are stable. */
function normalize(text: string): string {
  return text
    .toLocaleLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Why this prompt quizzes the topic word instead of the ideas behind it, or
 *  null when the prompt is fine. Pass the correct option when available: a
 *  question that names the topic AND answers with it is circular. */
export function wordCentricQuestionProblem(prompt: string, subject: string, correctOption?: string): string | null {
  const normalizedPrompt = normalize(prompt);
  const normalizedSubject = normalize(subject);
  if (!normalizedPrompt || !normalizedSubject) return null;

  // Spelling / pronunciation / etymology / abbreviation questions are always
  // about the word, never about the knowledge behind it.
  if (/\b(?:etymolog|pronounc|spell(?:ing|ed)?|abbreviat)/.test(normalizedPrompt)) {
    return "The question quizzed the topic word itself (spelling, pronunciation, etymology or abbreviation) instead of the ideas behind it. Please retry.";
  }

  // Bare definition shapes: "What is X?", "What does X mean?", "Define X"...
  const definitionShapes = [
    `what is ${normalizedSubject}`,
    `what are ${normalizedSubject}`,
    `whats ${normalizedSubject}`,
    `what does ${normalizedSubject} mean`,
    `what is meant by ${normalizedSubject}`,
    `what is the meaning of ${normalizedSubject}`,
    `what is the definition of ${normalizedSubject}`,
    `define ${normalizedSubject}`,
    `which word means ${normalizedSubject}`,
    `which term means ${normalizedSubject}`,
  ];
  if (definitionShapes.includes(normalizedPrompt)) {
    return "The question asked for a definition of the topic word instead of probing the ideas behind it. Please retry.";
  }

  // Circular question: the prompt already names the topic, and the correct
  // answer is (part of) that same topic. This is the "In X, which of these is
  // being described? … answer: X" template that quizzes the word, not ideas.
  const normalizedAnswer = correctOption ? normalize(correctOption) : "";
  if (
    normalizedAnswer.length >= 3 &&
    normalizedPrompt.includes(normalizedSubject) &&
    (normalizedAnswer.includes(normalizedSubject) || normalizedSubject.includes(normalizedAnswer))
  ) {
    return "The question named the topic and then used it as the correct answer. Ask about the ideas behind the topic instead. Please retry.";
  }

  // Lazy wrapper template: "In <topic>, which of these is being described?"
  // frames a generic definition match with the topic word instead of probing
  // one of its ideas.
  if (normalizedPrompt.startsWith(`in ${normalizedSubject}`) && /\bbeing described\b/.test(normalizedPrompt)) {
    return "The question wrapped a generic “which of these is being described” template around the topic word. Ask about a specific idea instead. Please retry.";
  }
  return null;
}
