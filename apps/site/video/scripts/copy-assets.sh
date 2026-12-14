#!/bin/sh
# Copy compressed site assets into video/public (git-ignored) so Remotion's
# staticFile() serves them offline during frame-by-frame rendering.
set -eu
cd "$(dirname "$0")/.."
rm -rf public/assets public/fonts
mkdir -p public/assets public/fonts
cp -R ../public/assets/vendors ../public/assets/brand ../public/assets/ink public/assets/
cp ../src/fonts/maple-mono-*.woff2 public/fonts/
echo "copied: $(du -sh public | cut -f1)"
