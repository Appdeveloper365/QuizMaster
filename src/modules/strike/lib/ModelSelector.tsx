import { useState } from "react";
import { AVAILABLE_MODELS, isWebLLMModelSafeOnPlatform } from "./modelConfig";
// Single source of truth for on-device models (Gemma, Llama, Qwen, Phi families).
// Keep this JSON in sync with demo-local-ai.html and LOCAL_AI_MODELS.md.
import localAIModelsData from "./localAIModels.json";

export interface ModelOption {
  id: string;
  label: string;
  family: string;
  /** Download size in MB; undefined for cloud models. */
  sizeMB?: number;
  tier: string;
  blurb: string;
  online: boolean;
  /** False when the model would get the page killed by the OS (oversize on iOS). */
  supported?: boolean;
}

// Cloud models from modelConfig.ts
const CLOUD_OPTIONS: ModelOption[] = AVAILABLE_MODELS.map(m => ({
  id: m.id,
  label: m.name,
  family: m.provider,
  tier: m.isOnline ? "cloud" : "on-device",
  blurb: m.description,
  online: m.isOnline,
  supported: m.isOnline || isWebLLMModelSafeOnPlatform(m.webllmModelId || m.id, m.sizeMB)
}));

// On-device MLC models from localAIModels.json. WebLLM accepts these ids
// directly, and TriviaGenerator.setModel() recognises any "*-MLC" id.
const LOCAL_OPTIONS: ModelOption[] = (localAIModelsData.models as any[]).map(m => ({
  id: m.id,
  label: m.label,
  family: m.family,
  sizeMB: m.sizeMB || 0,
  tier: m.tier || "primary",
  blurb: m.blurb || "",
  online: false,
  supported: isWebLLMModelSafeOnPlatform(m.id, m.sizeMB)
}));

// Cloud models first (so the default selection is visible at the top),
// then local models not already covered by the cloud list.
const cloudIds = new Set(CLOUD_OPTIONS.map(m => m.id));
const MODELS: ModelOption[] = [
  ...CLOUD_OPTIONS,
  ...LOCAL_OPTIONS.filter(m => !cloudIds.has(m.id))
];

interface ModelSelectorProps {
  selectedModel: string;
  onSelectModel: (modelId: string) => void;
}

export const CSS = `
.model-selector {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}
.model-selector-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.75rem;
  background: #1a1a2e;
  border-radius: 8px;
  cursor: pointer;
  border: 1px solid #333;
}
.model-selector-header:hover {
  background: #2a2a4e;
}
.selected-model-info {
  flex: 1;
}
.selected-label {
  font-weight: 600;
  color: #e0e0e0;
}
.selected-blurb {
  font-size: 0.85rem;
  color: #888;
}
.selected-size {
  font-size: 0.75rem;
  background: #444;
  padding: 2px 6px;
  border-radius: 4px;
}
.expand-icon {
  font-size: 1.2rem;
  color: #666;
}
.model-dropdown {
  position: relative;
}
.model-list {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  max-height: 400px;
  overflow-y: auto;
  background: #1a1a2e;
  border: 1px solid #333;
  border-radius: 8px;
  padding: 0.5rem;
  margin-top: 0.25rem;
  z-index: 100;
}
.model-item {
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
  padding: 0.75rem;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.2s;
}
.model-item:hover {
  background: #2a2a4e;
}
.model-item.selected {
  background: #3a3a5e;
}
.model-info {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
}
.model-name {
  font-weight: 600;
  color: #e0e0e0;
}
.model-family {
  font-size: 0.8rem;
  color: #888;
}
.model-blurb {
  font-size: 0.85rem;
  color: #aaa;
  margin-top: 0.25rem;
}
.model-size {
  font-size: 0.75rem;
  background: #444;
  padding: 2px 6px;
  border-radius: 4px;
  color: #888;
}
.model-item:hover .model-size {
  background: #555;
  color: #aaa;
}
.model-item.unsupported {
  opacity: 0.45;
  cursor: not-allowed;
}
.model-item.unsupported:hover {
  background: transparent;
}
.unsupported-note {
  font-size: 0.75rem;
  color: #ff9800;
  margin-top: 0.25rem;
}
.download-status {
  font-size: 0.75rem;
  margin-top: 0.25rem;
}
.download-status.downloading {
  color: #4a9eff;
}
.download-status.downloaded {
  color: #4caf50;
}
.download-status.needed {
  color: #ff9800;
}
`;

export function ModelSelector({ selectedModel, onSelectModel }: ModelSelectorProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  const models = MODELS;

  const selectedModelInfo = models.find(m => m.id === selectedModel);

  return (
    <div className="model-selector">
      <style>{CSS}</style>

      <div className="model-selector-header" onClick={() => setIsExpanded(!isExpanded)}>
        <div className="selected-model-info">
          <div className="selected-label">
            {selectedModelInfo?.label || "Select a model"}
          </div>
          <div className="selected-blurb">
            {selectedModelInfo?.blurb || "Choose a local AI model"}
          </div>
          {selectedModelInfo && (
            <span className="selected-size">
              {selectedModelInfo.online ? "cloud" : `${selectedModelInfo.sizeMB} MB`}
            </span>
          )}
        </div>
        <span className="expand-icon">{isExpanded ? "▲" : "▼"}</span>
      </div>

      {isExpanded && (
        <div className="model-dropdown">
          <div className="model-list">
            {models.map((model) => (
              <div
                key={model.id}
                className={`model-item ${model.id === selectedModel ? "selected" : ""} ${model.supported === false ? "unsupported" : ""}`}
                onClick={() => {
                  if (model.supported === false) return;
                  onSelectModel(model.id);
                  setIsExpanded(false);
                }}
              >
                <div className="model-info">
                  <div>
                    <div className="model-name">{model.label}</div>
                    <div className="model-family">{model.family}</div>
                  </div>
                  <span className="model-size">{model.online ? "cloud" : `${model.sizeMB} MB`}</span>
                </div>
                <div className="model-blurb">{model.blurb}</div>
                {model.supported === false && (
                  <div className="unsupported-note">Too large for iOS — use a cloud model instead</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
