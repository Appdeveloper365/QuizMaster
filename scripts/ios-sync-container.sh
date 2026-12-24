#!/bin/bash
# ios-sync-container.sh — runs INSIDE the node:22-bookworm container (see
# scripts/ios-sync.sh). Kept as a file so shell quoting stays sane.
set -e
apt-get update -qq && apt-get install -y -qq ruby-full build-essential git python3 >/dev/null 2>&1
gem install --no-document cocoapods >/dev/null 2>&1
mv /usr/local/bin/pod /usr/local/bin/pod-bin 2>/dev/null || true
printf '#!/bin/bash\nexec /usr/local/bin/pod-bin --allow-root "$@"\n' > /usr/local/bin/pod
chmod +x /usr/local/bin/pod
npm install --no-audit --no-fund >/dev/null 2>&1
[ -d ios ] || npx cap add ios
# Xcode 27+ requires deployment target >= 15.0; the Capacitor template ships 14.0.
sed -i "s/platform :ios, '14.0'/platform :ios, '15.0'/" ios/App/Podfile
sed -i 's/IPHONEOS_DEPLOYMENT_TARGET = 14.0/IPHONEOS_DEPLOYMENT_TARGET = 15.0/g' ios/App/App.xcodeproj/project.pbxproj
# Pin the Xcode project explicitly (exFAT AppleDouble sidecars can break
# CocoaPods auto-detection) — idempotent.
grep -q "^project " ios/App/Podfile || sed -i "s/^use_frameworks!/project 'App.xcodeproj'\nworkspace 'App'\nuse_frameworks!/" ios/App/Podfile
ruby scripts/patch-podfile.rb ios/App/Podfile
find ios -name "._*" -delete 2>/dev/null || true
sleep 1
npx cap sync ios
# Xcode 26+ SDKs enforce UIScene lifecycle adoption (apps without a scene
# manifest are killed at launch). Idempotent; runs after pod install.
ruby scripts/patch-ios-scenes.rb ios/App
# Background Assets plugin: copy the Swift source into the app and wire it
# into the Xcode target + Info.plist. Idempotent.
cp plugins/quizmaster-background-assets/ios/Sources/BackgroundAssetsPlugin.swift ios/App/App/
ruby scripts/patch-ba-plugin.rb ios/App
# Re-attach the Background Assets downloader extension + BAAppGroupID.
# `cap sync` regenerates project.pbxproj and strips them otherwise, which
# makes AssetPackManager trap (EXC_BREAKPOINT) on real iOS 26 devices.
python3 scripts/patch-ba-extension.py ios/App
# Manual App Store signing, scoped to the App target (CLI flags would leak
# into the Pods targets, which reject provisioning profiles).
if [ -n "${QM_TEAM_ID:-}" ] && [ -n "${QM_PROFILE:-}" ]; then
  ruby scripts/patch-ios-signing.rb ios/App "$QM_TEAM_ID" "$QM_PROFILE"
fi