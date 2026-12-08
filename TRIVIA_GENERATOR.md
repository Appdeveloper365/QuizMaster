# QuizMaster Trivia Question Generator

This implementation provides a comprehensive trivia question generation system that supports multiple AI models (WebLLM, OpenRouter, Puter) with caching and download functionality.

## Features

### AI Model Selection
- **Model Selector Dropdown**: Choose from multiple AI providers
  - WebLLM (on-device, fully offline)
  - OpenRouter (cloud-based, multiple model sizes)
  - Puter (cloud-based AI)
- **Configuration**: Each model has configurable parameters (maxTokens, temperature)

### Question Generation
- Generate trivia questions on any subject
- Difficulty levels: Easy, Medium, Hard
- AI-powered question creation with source verification
- Context-aware generation using the selected model

### Caching System
- **Persistent Cache**: Questions are cached locally for reuse
- **History Tracking**: Remembers the last 2 questions asked
- **Research Results**: Caches web research results for faster generation
- **Cache Management**: Clear cache functionality with statistics

### Download Functionality
- Export questions in JSON format
- Export questions in CSV format
- Downloadable files with custom filenames
- Preview functionality before download

## Files

### Core Implementation Files

1. **modelConfig.ts** - AI model configuration and definitions
   - AVAILABLE_MODELS array with all supported models
   - AIModel interface definition
   - Default model selection

2. **ModelSelector.tsx** - React component for model selection
   - Dropdown UI with model information
   - Visual indicators for online/offline models
   - Model details display (provider, description)

3. **triviaCache.ts** - Cache management system
   - Question storage and retrieval
   - History tracking (last 2 questions)
   - Research result caching
   - Cache statistics and management

4. **TriviaGenerator.ts** - Main question generation logic
   - Question generation with AI models
   - Prompt building for different model types
   - Response parsing and validation
   - Cache integration
   - Export and download functionality

5. **QuestionDownload.tsx** - Download UI component
   - Format selection (JSON/CSV)
   - Filename configuration
   - Download button
   - Preview functionality

6. **TriviaApp.tsx** - Complete application example
   - Full integration of all components
   - Model selection workflow
   - Question generation interface
   - Display of generated questions
   - Cache management UI

## Usage

### Basic Setup

```typescript
import { TriviaGenerator } from "./TriviaGenerator";
import { TriviaCache } from "./triviaCache";
import { ModelSelector } from "./ModelSelector";

// Initialize cache
const cache = new TriviaCache();

// Initialize generator
const generator = new TriviaGenerator(cache);

// Generate a question
const question = await generator.generateQuestion("History", "medium");
```

### Model Selection

```typescript
import { ModelSelector } from "./ModelSelector";

function handleModelSelect(modelId: string) {
  generator.setModel(modelId);
  // Generator now uses the selected model
}
```

`setModel()` accepts both ids from `modelConfig.ts` (cloud + default WebLLM models) and any on-device MLC build id from `localAIModels.json` (e.g. `"Qwen3.5-4B-q4f16_1-MLC"`).

### Provider Requirements & Fallback

Each provider has a runtime requirement; when it is missing the generator falls back to a clearly-labelled mock question (recorded in the question's `source` field) instead of crashing:

- **WebLLM**: requires `npm install @mlc-ai/web-llm` and a WebGPU-capable browser.
- **OpenRouter**: requires an API key — `generator.setApiKey("sk-or-...")`.
- **Puter**: requires puter.js on the page — `<script src="https://js.puter.com/v2/"></script>`.

### Fresh Questions (Bypass Cache)

```typescript
// Always call the model, even if this subject+difficulty is cached
const q = await generator.generateQuestion("History", "medium", undefined, { useCache: false });
```

### Download Questions

```typescript
// Download as JSON
generator.downloadQuestions("my-questions", "json");

// Download as CSV
generator.downloadQuestions("my-questions", "csv");
```

### Cache Management

```typescript
// Get cached questions
const questions = generator.getCachedQuestions();

// Clear cache
generator.clearCache();

// Get cache statistics
const stats = cache.getStats();
console.log(`Cached questions: ${stats.questionsCount}`);
```

## Integration with Existing QuizMaster App

To integrate with the existing QuizMaster application:

1. Copy all files to your project's `src/modules/strike/lib/` directory
2. Update the model selection UI in your app to use `ModelSelector`
3. Replace WebLLM calls with `TriviaGenerator` for question generation
4. Use `QuestionDownload` component for export functionality

## Customization

### Adding New AI Providers

1. Add model configuration to `modelConfig.ts`:
```typescript
{
  id: "custom-provider-1",
  name: "Custom Provider Model",
  provider: "Custom",
  description: "Custom AI provider",
  isOnline: true,
  maxTokens: 4096,
  temperature: 0.7
}
```

2. Implement provider-specific generation in `TriviaGenerator.ts`:
```typescript
private async generateWithCustomProvider(prompt: string, model: AIModel): Promise<string> {
  // Your API call implementation
}
```

### Customizing Cache Behavior

Modify cache settings in `triviaCache.ts`:
```typescript
private readonly HISTORY_LIMIT = 5; // Increase history limit
private readonly QUESTIONS_KEY = "custom_questions"; // Custom storage key
```

## Browser Compatibility

- Chrome/Edge: Full support
- Firefox: Full support
- Safari: Full support
- Mobile browsers: Full support

## Storage

The implementation uses browser local storage for caching:
- Questions: `quizmaster_questions`
- History: `quizmaster_history`
- Research: `quizmaster_research`

## Security Considerations

- API keys should be stored securely (not in client-side code)
- Consider using environment variables for production
- Implement proper authentication for cloud-based models
- Sanitize user inputs to prevent injection attacks

## Performance Optimization

- Questions are cached to reduce API calls
- Research results are stored for repeated topics
- Consider implementing debouncing for search functionality
- Use lazy loading for large question sets

## Development

```bash
npm install        # install deps
npm test           # run the vitest suite (Node, in-memory storage)
npm run typecheck  # tsc --noEmit
```

Tests use `MemoryStorage` (exported from `triviaCache.ts`) so they never
touch `localStorage` and run fine under Node. `TriviaCache` also falls back
to in-memory storage automatically when `localStorage` is unavailable.

## Future Enhancements

- Support for more AI providers
- Question validation and quality scoring
- Multi-language support
- Theme customization
- Export to other formats (PDF, HTML)
- Sync with cloud storage
- Question sharing functionality
