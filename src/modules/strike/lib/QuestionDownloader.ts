/** Save a Blob to disk via a temporary object-URL anchor (no external deps). */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export interface TriviaQuestion {
  id: string;
  category: string;
  difficulty: "easy" | "medium" | "hard";
  question: string;
  options: string[];
  answer: number;
  explanation: string;
  source?: string;
  modelUsed?: string;
  timestamp: number;
}

export interface QuestionBatch {
  questions: TriviaQuestion[];
  total: number;
  generatedAt: string;
}

/**
 * Download questions in various formats
 */
export class QuestionDownloader {
  private questions: TriviaQuestion[] = [];

  constructor(questions: TriviaQuestion[] = []) {
    this.questions = questions;
  }

  /**
   * Set questions to download
   */
  setQuestions(questions: TriviaQuestion[]) {
    this.questions = questions;
    return this;
  }

  /**
   * Download as JSON file
   */
  downloadJSON(filename: string = "trivia-questions.json") {
    const data: QuestionBatch = {
      questions: this.questions,
      total: this.questions.length,
      generatedAt: new Date().toISOString()
    };

    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    saveBlob(blob, filename);
  }

  /**
   * Download as CSV file
   */
  downloadCSV(filename: string = "trivia-questions.csv") {
    const headers = [
      "ID", "Category", "Difficulty", "Question", 
      "Option1", "Option2", "Option3", "Option4",
      "Answer", "Explanation", "Source", "Model", "Timestamp"
    ];

    const rows = this.questions.map(q => [
      q.id,
      q.category,
      q.difficulty,
      `"${q.question.replace(/"/g, '""')}"`,
      `"${q.options[0]?.replace(/"/g, '""') || ""}"`,
      `"${q.options[1]?.replace(/"/g, '""') || ""}"`,
      `"${q.options[2]?.replace(/"/g, '""') || ""}"`,
      `"${q.options[3]?.replace(/"/g, '""') || ""}"`,
      q.answer,
      `"${q.explanation.replace(/"/g, '""')}"`,
      q.source || "",
      q.modelUsed || "",
      new Date(q.timestamp).toISOString()
    ]);

    const csvContent = [headers.join(","), rows.join("\n")].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    saveBlob(blob, filename);
  }

  /**
   * Download as a single HTML file with all questions
   */
  downloadHTML(filename: string = "trivia-questions.html") {
    const html = `<!DOCTYPE html>
<html>
<head>
  <title>Trivia Questions</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 20px; background: #1a1a2e; color: #e0e0e0; }
    h1 { color: #4a9eff; }
    .question { background: #2a2a4e; padding: 15px; margin: 10px 0; border-radius: 8px; }
    .category { font-size: 0.8rem; color: #888; }
    .difficulty { font-weight: bold; }
    .difficulty.easy { color: #4caf50; }
    .difficulty.medium { color: #ff9800; }
    .difficulty.hard { color: #f44336; }
    .question-text { font-size: 1.1rem; margin: 10px 0; }
    .options { margin: 10px 0; }
    .option { margin: 5px 0; }
    .answer { color: #4caf50; font-weight: bold; }
    .explanation { color: #aaa; font-style: italic; margin-top: 10px; }
  </style>
</head>
<body>
  <h1>Trivia Questions (${this.questions.length} questions)</h1>
  <p>Generated: ${new Date().toLocaleString()}</p>
  ${this.questions.map(q => `
  <div class="question">
    <div class="category">${q.category} - <span class="difficulty ${q.difficulty}">${q.difficulty}</span></div>
    <div class="question-text">${q.question}</div>
    <div class="options">
      ${q.options.map((opt, i) => `<div class="option">${i === q.answer ? "✓ " : "○ "}${opt}</div>`).join("")}
    </div>
    <div class="answer">Correct Answer: Option ${q.answer + 1}</div>
    <div class="explanation">${q.explanation}</div>
  </div>
  `).join("")}
</body>
</html>`;

    const blob = new Blob([html], { type: "text/html" });
    saveBlob(blob, filename);
  }

  /**
   * Get questions count
   */
  getCount(): number {
    return this.questions.length;
  }
}

/**
 * Export utility functions
 */
export const downloadQuestions = (questions: TriviaQuestion[], format: "json" | "csv" | "html" = "json", filename?: string) => {
  const downloader = new QuestionDownloader(questions);
  
  switch (format) {
    case "json":
      downloader.downloadJSON(filename || "trivia-questions.json");
      break;
    case "csv":
      downloader.downloadCSV(filename || "trivia-questions.csv");
      break;
    case "html":
      downloader.downloadHTML(filename || "trivia-questions.html");
      break;
  }
};

/**
 * Export type definitions
 */
export type QuestionFormat = "json" | "csv" | "html";
