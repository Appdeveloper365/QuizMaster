#!/bin/zsh
# package-model-assets.sh — package WebLLM models into Apple Background Assets
# asset packs (.aar) for App Store delivery outside the app binary.
#
# Usage:
#   ./scripts/package-model-assets.sh --ios-safe        # 0.8B + 1.7B (iOS-safe tiers)
#   ./scripts/package-model-assets.sh --all             # every model in MODELS
#   ./scripts/package-model-assets.sh Qwen3.5-0.8B-q4f16_1-MLC   # specific ids
#
# Prerequisite: model weights fetched into public/models/<model-id>/
#   (npm run fetch:model <model-id> — see ANDROID.md "ship an on-device model").
#
# Output: ba-packs/<pack-id>.aar  (upload to App Store Connect — see
# BACKGROUND-ASSETS.md for the full delivery workflow).
set -e
cd "$(dirname "$0")/.."

MODELS_DIR=public/models
OUT_DIR=ba-packs
PROJECT_DIR="$PWD"
# App Store Connect allows only letters, digits and hyphens in asset pack IDs
# (no dots), so the reverse-DNS prefix is hyphen-joined.
BUNDLE_PREFIX=com-appdeveloper365-quizmaster-models

# iOS-safe tiers per src/modules/forge/lib/webllm.ts (IOS_SAFE_MODEL_MB = 1000),
# plus the Llama 3.2 3B trial model (IOS_TRIAL_MODEL_IDS) being validated on
# TestFlight hardware despite its size.
IOS_SAFE_IDS=(
  "Llama-3.2-3B-Instruct-q4f16_1-MLC"
)
ALL_IDS=(
  "Llama-3.2-3B-Instruct-q4f16_1-MLC"
  "gemma3-1b-it-q4f16_1-MLC"
  "gemma-2-2b-it-q4f16_1-MLC"
  "gemma-2-9b-it-q4f16_1-MLC"
)

# Collect requested ids.
IDS=()
if [ "$1" = "--ios-safe" ] || [ -z "$1" ]; then
  IDS=("${IOS_SAFE_IDS[@]}")
elif [ "$1" = "--all" ]; then
  IDS=("${ALL_IDS[@]}")
else
  IDS=("$@")
fi

mkdir -p "$OUT_DIR"

for id in "${IDS[@]}"; do
  src="$MODELS_DIR/$id"
  if [ ! -d "$src" ] || [ -z "$(ls -A "$src" 2>/dev/null)" ]; then
    echo "!! MISSING: $src"
    echo "   Fetch the weights first:  npm run fetch:model $id"
    exit 1
  fi

  # Reverse-DNS pack id: lowercase, non-alphanumerics -> dashes.
  pack_id="$(echo "$id" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/-/g; s/--*/-/g; s/^-//; s/-$//')"
  manifest="$OUT_DIR/Manifest.$pack_id.json"

  cat > "$manifest" <<EOF
{
  "assetPackID": "$BUNDLE_PREFIX-$pack_id",
  "downloadPolicy": {
    "onDemand": {}
  },
  "fileSelectors": [
    { "directory": "models/$id" }
  ],
  "platforms": [ "iOS" ],
  "sourceRoot": "../public"
}
EOF

  echo "==> Evaluating manifest for $id"
  xcrun ba-package evaluate "$manifest"

  echo "==> Packaging $id -> $OUT_DIR/$pack_id.aar"
  # ba-package resolves -o against the manifest's sourceRoot, so pass an
  # absolute output path.
  xcrun ba-package package "$manifest" -o "$PROJECT_DIR/$OUT_DIR/$pack_id.aar"
  ls -lh "$OUT_DIR/$pack_id.aar"
done

echo
echo "Done. Upload the .aar files to App Store Connect (see BACKGROUND-ASSETS.md)."