import { useState } from "react";
import { TriviaGenerator } from "./TriviaGenerator";

interface QuestionDownloadProps {
  generator: TriviaGenerator;
}

export function QuestionDownload({ generator }: QuestionDownloadProps) {
  const [format, setFormat] = useState<"json" | "csv">("json");
  const [filename, setFilename] = useState("trivia-questions");
  const [isDownloading, setIsDownloading] = useState(false);

  const handleDownload = async () => {
    setIsDownloading(true);
    generator.downloadQuestions(filename, format);
    setIsDownloading(false);
  };

  const handleExportPreview = () => {
    const content = generator.exportQuestions(format);
    const blob = new Blob([content], { type: format === "json" ? "application/json" : "text/csv" });
    const url = URL.createObjectURL(blob);
    const win = window.open(url);
    if (win) {
      win.focus();
    }
  };

  return (
    <div className="question-download">
      <div className="download-section">
        <h3>Download Questions</h3>
        <p className="download-subtitle">
          Export your generated trivia questions for offline use or sharing.
        </p>
      </div>

      <div className="download-controls">
        <div className="download-form-group">
          <label htmlFor="filename">Filename:</label>
          <input
            type="text"
            id="filename"
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
            placeholder="trivia-questions"
            className="filename-input"
          />
        </div>

        <div className="download-form-group">
          <label htmlFor="format">Format:</label>
          <select
            id="format"
            value={format}
            onChange={(e) => setFormat(e.target.value as "json" | "csv")}
            className="format-select"
          >
            <option value="json">JSON</option>
            <option value="csv">CSV</option>
          </select>
        </div>

        <div className="download-buttons">
          <button
            onClick={handleDownload}
            disabled={isDownloading}
            className="download-btn primary"
          >
            {isDownloading ? "Downloading..." : `Download .${format}`}
          </button>
          <button
            onClick={handleExportPreview}
            className="download-btn secondary"
          >
            Preview
          </button>
        </div>
      </div>

      <div className="download-info">
        <h4>Available Questions: {generator.getCachedQuestions().length}</h4>
        <p className="download-tips">
          <strong>Tips:</strong>
          <ul>
            <li>JSON format includes full question metadata</li>
            <li>CSV format is suitable for spreadsheet import</li>
            <li>Downloaded files are stored locally on your device</li>
          </ul>
        </p>
      </div>
    </div>
  );
}

// CSS styles
export const downloadStyles = `
.question-download {
  padding: 24px;
  background: #f8fafc;
  border-radius: 12px;
  margin: 20px 0;
}

.download-section {
  margin-bottom: 24px;
}

.download-section h3 {
  margin: 0 0 8px 0;
  color: #1e293b;
}

.download-subtitle {
  margin: 0;
  color: #64748b;
  font-size: 14px;
}

.download-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 24px;
  align-items: flex-start;
}

.download-form-group {
  flex: 1;
  min-width: 200px;
}

.download-form-group label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
  color: #334155;
}

.filename-input,
.format-select {
  width: 100%;
  padding: 10px 12px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 14px;
  transition: border-color 0.2s;
}

.filename-input:focus,
.format-select:focus {
  outline: none;
  border-color: #6366f6;
  box-shadow: 0 0 0 2px rgba(99, 102, 246, 0.2);
}

.download-buttons {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}

.download-btn {
  padding: 10px 20px;
  border: none;
  border-radius: 6px;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s;
}

.download-btn.primary {
  background: #6366f6;
  color: white;
}

.download-btn.primary:hover {
  background: #5a67d8;
}

.download-btn.secondary {
  background: #e2e8f0;
  color: #475569;
}

.download-btn.secondary:hover {
  background: #cbd5e1;
}

.download-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.download-info {
  margin-top: 24px;
  padding: 16px;
  background: white;
  border-radius: 8px;
  border: 1px solid #e2e8f0;
}

.download-info h4 {
  margin: 0 0 12px 0;
  color: #1e293b;
}

.download-tips {
  margin: 0;
  font-size: 13px;
  color: #64748b;
}

.download-tips ul {
  margin: 8px 0 0 20px;
  padding: 0;
}

.download-tips li {
  margin: 4px 0;
}
`;

export const CSS = downloadStyles;
