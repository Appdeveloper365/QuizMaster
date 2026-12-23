#!/bin/zsh
# ios-sync.sh — one-command iOS sync for this machine.
#
# Why a script? This Mac has no CocoaPods (system Ruby 2.6 can't compile the
# native gems on macOS 26 / Xcode 27 SDKs), and the project drive is exFAT,
# which Docker's file sharing reads unreliably. So the sync runs in a Linux
# container against a local-disk working copy, then copies the generated
# ios/ project back.
#
# Usage: ./scripts/ios-sync.sh   (run from the project root)
set -e
cd "$(dirname "$0")/.."
PROJECT="$PWD"
WORK=/Users/b/QuizMaster-ios-work

echo "==> Building web assets (dist-app)"
export PATH="$PROJECT/.node/bin:$PATH"
npm run build:app

# iOS decision: do NOT bundle model weights in the IPA — they ship as
# Background Assets packs instead (scripts/package-model-assets.sh). Android
# keeps bundling them in the APK, so strip only the iOS-staged copy.
if [ -d dist-app/models ]; then
  echo "==> Stripping model weights from dist-app (iOS ships them via Background Assets)"
  find dist-app/models -mindepth 1 -not -name 'bundled-manifest.json' -delete
fi

echo "==> Staging local working copy"
mkdir -p "$WORK"
rsync -a --delete --exclude 'node_modules' --exclude '/ios' --exclude '._*' \
  package.json package-lock.json capacitor.config.ts scripts plugins dist-app "$WORK/"

echo "==> cap add/sync ios in container"
docker run --rm -v "$WORK:/work" -w /work -e LANG=C.UTF-8 \
  -e QM_TEAM_ID -e QM_PROFILE \
  node:22-bookworm bash scripts/ios-sync-container.sh

echo "==> Copying ios/ back to the project drive"
rsync -a --exclude '._*' "$WORK/ios/" "$PROJECT/ios/"
find "$PROJECT/ios" -name "._*" -delete 2>/dev/null || true
# rsync merges without deleting — drop stale model weights from earlier runs
# (same rule as the dist-app strip above).
if [ -d "$PROJECT/ios/App/App/public/models" ]; then
  find "$PROJECT/ios/App/App/public/models" -mindepth 1 -not -name 'bundled-manifest.json' -delete
fi
cp "$WORK/package-lock.json" "$PROJECT/package-lock.json"

echo "==> Installing app icon"
./scripts/generate-ios-icon.sh

echo "==> iOS sync complete. Build with:"
echo "    xcodebuild -workspace ios/App/App.xcworkspace -scheme App -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath /tmp/qm-dd CODE_SIGNING_ALLOWED=NO build"