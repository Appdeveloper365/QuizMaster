import { useState, useEffect } from "react";
import { ModelSelector, CSS as modelSelectorCSS } from "./ModelSelector";
import { QuestionDownload, CSS as questionDownloadCSS } from "./QuestionDownload";
import { TriviaGenerator } from "./TriviaGenerator";
import { getDefaultModelId } from "./modelConfig";

export function TriviaApp() {
  // Platform-aware default: the 4B on-device model is unsafe on iOS
  // (the OS kills the page mid-load), so iOS starts on a cloud model.
  const [selectedModelId, setSelectedModelId] = useState<string>(getDefaultModelId());
  const [generator, setGenerator] = useState<TriviaGenerator>(() => new TriviaGenerator());
  const [subject, setSubject] = useState("General Knowledge");
  const [difficulty, setDifficulty] = useState<"easy" | "medium" | "hard">("medium");
  const [generatedQuestion, setGeneratedQuestion] = useState<any>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [cacheNote, setCacheNote] = useState<string | null>(null);

  // Inject component styles once, after mount. (Module-scope injection would
  // crash: appCSS is declared below and is not initialized yet — TDZ.)
  useEffect(() => {
    const STYLE_ID = "trivia-app-styles";
    if (document.getElementById(STYLE_ID)) return;
    const styleElement = document.createElement("style");
    styleElement.id = STYLE_ID;
    styleElement.textContent = `${modelSelectorCSS}\n${questionDownloadCSS}\n${appCSS}`;
    document.head.appendChild(styleElement);
    return () => { document.getElementById(STYLE_ID)?.remove(); };
  }, []);

  // Initialize generator with selected model
  useEffect(() => {
    const newGenerator = new TriviaGenerator();
    newGenerator.setModel(selectedModelId);
    setGenerator(newGenerator);
  }, [selectedModelId]);

  const handleModelSelect = (modelId: string) => {
    setSelectedModelId(modelId);
    const newGenerator = new TriviaGenerator();
    newGenerator.setModel(modelId);
    setGenerator(newGenerator);
  };

  const handleGenerateQuestion = async () => {
    setIsLoading(true);
    try {
      const question = await generator.generateQuestion(subject, difficulty);
      setGeneratedQuestion(question);
      setCacheNote("Question cached successfully");
      setTimeout(() => setCacheNote(null), 3000);
    } catch (error) {
      console.error("Failed to generate question:", error);
      setCacheNote("Failed to generate question");
    } finally {
      setIsLoading(false);
    }
  };

  const handleClearCache = () => {
    generator.clearCache();
    setCacheNote("Cache cleared");
    setGeneratedQuestion(null);
    setTimeout(() => setCacheNote(null), 3000);
  };

  return (
    <div className="trivia-app">
      <div className="app-header">
        <h1>Trivia Question Generator</h1>
        <p className="app-subtitle">AI-powered trivia with model selection, caching, and download</p>
      </div>

      {/* Model Selector */}
      <div className="model-selection-section">
        <h2>AI Model Selection</h2>
        <p className="section-subtitle">Choose your preferred AI provider for question generation</p>
        <ModelSelector selectedModel={selectedModelId} onSelectModel={handleModelSelect} />
      </div>

      {/* Question Generation */}
      <div className="generation-section">
        <h2>Generate Questions</h2>
        <p className="section-subtitle">Create trivia questions using the selected AI model</p>
        
        <div className="generation-controls">
          <div className="control-group">
            <label htmlFor="subject">Subject:</label>
            <input
              type="text"
              id="subject"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="e.g., History, Science, Literature"
              className="input-field"
            />
          </div>

          <div className="control-group">
            <label htmlFor="difficulty">Difficulty:</label>
            <select
              id="difficulty"
              value={difficulty}
              onChange={(e) => setDifficulty(e.target.value as "easy" | "medium" | "hard")}
              className="select-field"
            >
              <option value="easy">Easy</option>
              <option value="medium">Medium</option>
              <option value="hard">Hard</option>
            </select>
          </div>

          <button
            onClick={handleGenerateQuestion}
            disabled={isLoading}
            className="generate-btn"
          >
            {isLoading ? "Generating..." : "Generate Question"}
          </button>
        </div>
      </div>

      {/* Generated Question Display */}
      {generatedQuestion && (
        <div className="generated-question-section">
          <h2>Generated Question</h2>
          <div className="question-card">
            <div className="question-header">
              <span className="question-meta">
                <span className="meta-item">Subject: {generatedQuestion.subject}</span>
                <span className="meta-item">Difficulty: {generatedQuestion.difficulty}</span>
                <span className="meta-item">Model: {generatedQuestion.modelId}</span>
              </span>
            </div>
            <div className="question-text">{generatedQuestion.question}</div>
            <div className="question-options">
              {generatedQuestion.options.map((option: string, index: number) => (
                <div key={index} className={`option ${option === generatedQuestion.correctAnswer ? "correct" : ""}`}>
                  <span className="option-label">{String.fromCharCode(65 + index)}.</span>
                  <span className="option-text">{option}</span>
                  {option === generatedQuestion.correctAnswer && (
                    <span className="correct-badge">✓</span>
                  )}
                </div>
              ))}
            </div>
            <div className="question-explanation">
              <strong>Explanation:</strong> {generatedQuestion.explanation}
            </div>
            <div className="question-source">
              <strong>Source:</strong> {generatedQuestion.source}
            </div>
          </div>
        </div>
      )}

      {/* Cache Status */}
      <div className="cache-section">
        <h2>Cache Management</h2>
        <p className="section-subtitle">Manage your cached questions and settings</p>
        
        <div className="cache-info">
          <p>Questions in cache: {generator.getCachedQuestions().length}</p>
        </div>

        <div className="cache-actions">
          <button onClick={handleClearCache} className="cache-btn danger">
            Clear Cache
          </button>
        </div>
      </div>

      {/* Download Section */}
      <div className="download-section">
        <h2>Download Questions</h2>
        <p className="section-subtitle">Export your generated questions for offline use</p>
        <QuestionDownload generator={generator} />
      </div>

      {/* Status Notification */}
      {cacheNote && (
        <div className="status-notification">
          {cacheNote}
        </div>
      )}

      {/* CSS Styles */}
      <style>{appCSS}</style>
    </div>
  );
}

const appCSS = `
.trivia-app {
  max-width: 900px;
  margin: 0 auto;
  padding: 20px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}

.app-header {
  text-align: center;
  margin-bottom: 32px;
}

.app-header h1 {
  color: #1e293b;
  margin-bottom: 8px;
}

.app-subtitle {
  color: #64748b;
  margin: 0;
}

.section-subtitle {
  color: #64748b;
  font-size: 14px;
  margin: 4px 0 20px 0;
}

.model-selection-section,
.generation-section,
.generated-question-section,
.cache-section,
.download-section {
  margin-bottom: 32px;
}

.model-selection-section h2,
.generation-section h2,
.generated-question-section h2,
.cache-section h2,
.download-section h2 {
  color: #1e293b;
  margin: 0 0 12px 0;
}

.generation-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: flex-start;
}

.control-group {
  flex: 1;
  min-width: 200px;
}

.control-group label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
  color: #334155;
}

.input-field,
.select-field {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 14px;
}

.input-field:focus,
.select-field:focus {
  outline: none;
  border-color: #6366f6;
  box-shadow: 0 0 0 2px rgba(99, 102, 246, 0.2);
}

.generate-btn {
  padding: 12px 24px;
  background: #6366f6;
  color: white;
  border: none;
  border-radius: 6px;
  font-size: 16px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.2s;
  align-self: flex-end;
}

.generate-btn:hover {
  background: #5a67d8;
}

.generate-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.question-card {
  background: white;
  padding: 24px;
  border-radius: 12px;
  border: 1px solid #e2e8f0;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.05);
}

.question-header {
  margin-bottom: 16px;
}

.question-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

.meta-item {
  background: #f1f5f9;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  color: #64748b;
}

.question-text {
  font-size: 18px;
  font-weight: 600;
  margin-bottom: 20px;
  color: #1e293b;
}

.question-options {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.option {
  display: flex;
  align-items: center;
  padding: 12px;
  background: #f8fafc;
  border-radius: 8px;
}

.option.correct {
  background: #dcfce7;
  border: 1px solid #22c55e;
}

.option-label {
  font-weight: 600;
  color: #64748b;
  margin-right: 12px;
}

.option-text {
  flex: 1;
}

.correct-badge {
  background: #22c55e;
  color: white;
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
}

.question-explanation,
.question-source {
  margin-top: 16px;
  padding: 12px;
  background: #f1f5f9;
  border-radius: 6px;
}

.question-explanation strong,
.question-source strong {
  color: #1e293b;
}

.cache-info {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 16px;
  background: #f8fafc;
  border-radius: 8px;
}

.cache-info p {
  margin: 0;
  font-size: 14px;
  color: #64748b;
}

.cache-actions {
  display: flex;
  gap: 12px;
  margin-top: 16px;
}

.cache-btn {
  padding: 10px 20px;
  border: none;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
}

.cache-btn.danger {
  background: #ef4444;
  color: white;
}

.cache-btn.danger:hover {
  background: #dc2626;
}

.status-notification {
  position: fixed;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  padding: 12px 24px;
  background: #1e293b;
  color: white;
  border-radius: 8px;
  font-size: 14px;
  animation: slideUp 0.3s ease-out;
}

@keyframes slideUp {
  from {
    opacity: 0;
    transform: translate(-50%, 20px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}
`;

export default TriviaApp;
