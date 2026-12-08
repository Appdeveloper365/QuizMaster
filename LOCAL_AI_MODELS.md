# Local AI Models for Trivia Question Generation

This project supports downloading and using local AI models (Gemma, Llama, Qwen) for trivia question generation without requiring cloud access.

## Supported Local Models

### Gemma Models (Google)
| Model | Size | Description |
|-------|------|-------------|
| Gemma 3 1B | 711 MB | Newest ultra-lightweight model |
| Gemma 2B | 1.4 GB | Lightweight, fast generation |
| Gemma 2 2B | 1.9 GB | Improved version |
| Gemma 2 9B | 6.3 GB | Stronger reasoning capability |

### Llama Models (Meta)
| Model | Size | Description |
|-------|------|-------------|
| Llama 3.2 1B | 879 MB | Lightweight Meta model |
| Llama 3.2 3B | 2.2 GB | Balanced performance |
| Llama 3.1 8B | 4.9 GB | Powerful model |
| Llama 2 7B | 4.5 GB | Proven reliable model |

### Qwen Models (Alibaba)
| Model | Size | Description |
|-------|------|-------------|
| Qwen 3 0.6B | 1.4 GB | Ultra-lightweight |
| Qwen 3 1.7B | 2.0 GB | Fast + smart |
| Qwen 3 4B | 3.4 GB | Strong reasoning |
| Qwen 3.5 0.8B | 1.6 GB | Latest Qwen version |
| Qwen 3.5 4B | 3.8 GB | Default recommended model |
| Qwen 2.5 0.5B | 945 MB | Tiny but powerful |

### Phi Models (Microsoft)

| Model | Size | Description |
|-------|------|-------------|
| Phi-3 Mini 4K Instruct | 3.6 GB | Microsoft compact model |

## Downloading Models

### Option 1: Using the Model Selector (Recommended)

1. Open the trivia app
2. Click on the model selector dropdown
3. Choose a model from the list
4. The model will be downloaded automatically when you first use it

### Option 2: Manual Download via Script

```bash
# Download a specific model
npm run fetch:model -- gemma-2b-it-q4f16_1-MLC

# Download multiple models
npm run fetch:model -- Llama-3.2-3B-Instruct-q4f16_1-MLC Qwen3-4B-q4f16_1-MLC

# Download all supported models
npm run fetch:model -- gemma-2b-it-q4f16_1-MLC gemma-2-2b-it-q4f16_1-MLC gemma-2-9b-it-q4f16_1-MLC gemma3-1b-it-q4f16_1-MLC Llama-3.2-1B-Instruct-q4f16_1-MLC Llama-3.2-3B-Instruct-q4f16_1-MLC Llama-3.1-8B-Instruct-q4f16_1-MLC Llama-2-7b-chat-hf-q4f16_1-MLC Qwen3-0.6B-q4f16_1-MLC Qwen3-1.7B-q4f16_1-MLC Qwen3-4B-q4f16_1-MLC Qwen3.5-0.8B-q4f16_1-MLC Qwen3.5-4B-q4f16_1-MLC Qwen2.5-0.5B-Instruct-q4f16_1-MLC
```

### Option 3: Using the Fetch Script Directly

```bash
node scripts/fetch-model.mjs gemma-2b-it-q4f16_1-MLC
```

## Using Local Models

Once downloaded, local models are stored in `public/models/` and can be used offline:

1. **Select Model**: Use the model selector dropdown to choose your preferred model
2. **Generate Questions**: Click "Generate Questions" - the app will use the selected local model
3. **Download Results**: Export questions in JSON, CSV, or HTML format

## Model Selection Guide

### For Fast Generation (Low RAM devices):
- **Gemma 3 1B** (711 MB) - Ultra-lightweight, instant load
- **Qwen 3 0.6B** (1.4 GB) - Very fast, good for simple questions

### For Balanced Performance:
- **Qwen 3 1.7B** (2.0 GB) - Fast with good quality
- **Llama 3.2 1B** (879 MB) - Lightweight but capable
- **Qwen 2.5 0.5B** (945 MB) - Tiny but powerful

### For Best Quality:
- **Qwen 3.5 4B** (3.8 GB) - Recommended default model
- **Qwen 3 4B** (3.4 GB) - Excellent reasoning
- **Llama 3.2 3B** (2.2 GB) - Great balance
- **Gemma 2 9B** (6.3 GB) - Stronger capability

### For Expert Level:
- **Llama 3.1 8B** (4.9 GB) - Most powerful available
- **Llama 2 7B** (4.5 GB) - Proven reliability
- **Qwen 3.5 4B** (3.8 GB) - Deep reasoning

## Downloading Generated Questions

### JSON Format (Recommended for developers)
```json
{
  "questions": [
    {
      "id": "q-1",
      "category": "Science",
      "difficulty": "medium",
      "question": "What is the chemical symbol for Gold?",
      "options": ["Au", "Ag", "Fe", "Cu"],
      "answer": 0,
      "explanation": "Au comes from the Latin word 'Aurum'",
      "modelUsed": "Qwen3.5-4B-q4f16_1-MLC",
      "timestamp": 1699999999000
    }
  ],
  "total": 1,
  "generatedAt": "2023-11-14T10:30:00.000Z"
}
```

### CSV Format (For spreadsheets)
```
ID,Category,Difficulty,Question,Option1,Option2,Option3,Option4,Answer,Explanation,Source,Model,Timestamp
q-1,Science,medium,"What is the chemical symbol for Gold?","Au","Ag","Fe","Cu",0,"Au comes from the Latin word 'Aurum'",,Qwen3.5-4B-q4f16_1-MLC,2023-11-14T10:30:00.000Z
```

### HTML Format (For web sharing)
- Beautiful formatted display
- Color-coded difficulty levels
- Answer highlighting

## System Requirements

### Minimum Requirements (for 1-2GB models):
- RAM: 4 GB minimum
- Storage: 3 GB free space
- Browser: Modern browser with WebAssembly support

### Recommended Requirements (for 3-8GB models):
- RAM: 8 GB minimum
- Storage: 10 GB free space
- Browser: Chrome, Firefox, Safari, or Edge

## Troubleshooting

### Model Not Downloading
1. Check internet connection
2. Try a different model (some may be temporarily unavailable)
3. Clear browser cache and retry

### Model Takes Too Long to Load
1. Choose a smaller model (1-2GB instead of 4-8GB)
2. Close other tabs/applications to free RAM
3. Restart your browser

### Out of Memory Error
1. Select a smaller model
2. Restart your browser
3. Close other tabs and applications

## Privacy & Security

All local models run entirely on your device:
- No data sent to cloud servers
- Questions generated locally
- No internet connection required after download

## Credits

- **Gemma**: Google
- **Llama**: Meta
- **Qwen**: Alibaba Cloud
- **Phi**: Microsoft
- **WebLLM**: MLC AI
