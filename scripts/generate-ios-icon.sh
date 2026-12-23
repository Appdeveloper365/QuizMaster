#!/bin/zsh
# generate-ios-icon.sh — build the iOS AppIcon (1024x1024, no alpha) from the
# project's vector icon and install it into the Capacitor Xcode project.
#
# Pipeline: public/icon.svg -> full-bleed square SVG (image element pinned to
#           the full canvas) -> WebKit raster via render-icon.swift (1024,
#           opaque, alpha-free) -> AppIcon.appiconset
#
# NOTE: the SVG's <image> element carries no x/y/width/height, so renderers
# that honor intrinsic sizing place (and crop) it incorrectly. The template
# step below pins it to the full 512x512 canvas, which both QuickLook and
# WebKit render correctly. WebKit (the engine the app itself uses) is the
# primary rasterizer; qlmanage is only a fallback.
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

# 1. Full-bleed variant: pin the render size and anchor the embedded image to
#    the full canvas so no renderer can offset or crop it.
python3 - "$SRC_SVG" "$TEMPLATE_SVG" << 'PYEOF'
import sys
src, dst = sys.argv[1], sys.argv[2]
data = open(src, encoding="utf-8").read()
# Pin the SVG render size.
data = data.replace(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">',
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512">',
)
data = data.replace(
    '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">',
    '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512">',
)
# Anchor the embedded image to the full canvas (idempotent: skip if already anchored).
if '<image x=' not in data:
    data = data.replace(
        '<image href=',
        '<image x="0" y="0" width="512" height="512" preserveAspectRatio="xMidYMid slice" href=',
        1,
    )
open(dst, "w", encoding="utf-8").write(data)
print("template written:", dst)
PYEOF

# 2. Rasterize with WebKit (primary — same engine the app uses).
if swift scripts/render-icon.swift "$TEMPLATE_SVG" "$RAW_PNG" 1024; then
  echo "WebKit raster OK."
else
  # 3. Fallback: QuickLook raster + flatten.
  echo "WebKit raster failed — falling back to qlmanage."
  qlmanage -t -s 1024 -o /tmp "$TEMPLATE_SVG" >/dev/null 2>&1
  mv /tmp/$(basename "$TEMPLATE_SVG").png "$RAW_PNG"
  swift scripts/flatten-icon.swift "$RAW_PNG" "$FINAL_PNG"
  cp "$FINAL_PNG" "$APPICONSET/AppIcon-512@2x.png"
  sips -g pixelWidth -g pixelHeight -g hasAlpha "$APPICONSET/AppIcon-512@2x.png"
  echo "iOS AppIcon installed (qlmanage fallback)."
  exit 0
fi

# 4. Install into the asset catalog (single universal 1024 slot).
cp "$RAW_PNG" "$APPICONSET/AppIcon-512@2x.png"
sips -g pixelWidth -g pixelHeight -g hasAlpha "$APPICONSET/AppIcon-512@2x.png"
echo "iOS AppIcon installed."