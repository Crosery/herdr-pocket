#!/bin/sh
# Copy compressed site assets into video/public (git-ignored) so Remotion's
# staticFile() serves them offline during frame-by-frame rendering.
# Preserves pre-staged 2x/3x PNG captures in public/assets/captures/ if present.
set -eu
cd "$(dirname "$0")/.."
mkdir -p public/assets public/fonts
rm -rf public/assets/vendors public/assets/brand public/assets/ink public/assets/companions public/assets/showcase
cp -R ../public/assets/vendors ../public/assets/brand ../public/assets/ink ../public/assets/companions ../public/assets/showcase public/assets/
cp ../src/fonts/maple-mono-*.woff2 public/fonts/
echo "copied: $(du -sh public | cut -f1)"
