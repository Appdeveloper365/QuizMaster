#!/bin/zsh
# generate-ios-icon.sh — build the iOS AppIcon (1024x1024, no alpha) from the
# project's vector icon and install it into the Capacitor Xcode project.
#
# Pipeline: public/icon.svg -> full-bleed square SVG -> qlmanage raster (1024)
#           -> swift flatten-icon.swift (opaque, alpha-free) -> AppIcon.appiconset
#
# Run from the project root after `cap add ios`.
set -e
cd "$(dirname "$0")/.."

SRC_SVG=public/icon.svg
TEMPLATE_SVG=/tmp/quizmaster-icon-fullbleed.svg
RAW_PNG=/tmp/quizmaster-icon-raw.png
FINAL_PNG=/tmp/quizmaster-icon-1024.png
APPICONSET=ios/App/App/Assets.xcassets/AppIcon.appiconset

[ -d "$APPICONSET" ] || { echo "error: $APPICONSET not found — run 'cap add ios' first"; exit 1; }

# 1. Full-bleed variant: drop the rounded-corner radius so iOS's own mask
#    shapes the icon, and pin the render size.
sed 's/rx="116"//; s|<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">|<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512">|' \
  "$SRC_SVG" > "$TEMPLATE_SVG"

# 2. Rasterize via QuickLook.
qlmanage -t -s 1024 -o /tmp "$TEMPLATE_SVG" >/dev/null 2>&1
mv /tmp/$(basename "$TEMPLATE_SVG").png "$RAW_PNG"

# 3. Flatten onto opaque background, strip alpha channel (App Store requirement).
swift scripts/flatten-icon.swift "$RAW_PNG" "$FINAL_PNG"

# 4. Install into the asset catalog (single universal 1024 slot).
cp "$FINAL_PNG" "$APPICONSET/AppIcon-512@2x.png"
sips -g pixelWidth -g pixelHeight -g hasAlpha "$APPICONSET/AppIcon-512@2x.png"
echo "iOS AppIcon installed."