#!/usr/bin/env bash
set -euo pipefail

# Packages the standalone CEF 158 native browser engine plugin (`herdr-pocket-cef`)
# into a self-contained tarball + SHA256SUMS for on-demand installation from
# Herdr Pocket's Extensions Marketplace.
#
# Usage:
#   ./scripts/package-cef.sh [version] [platform] [out_dir]
#   ./scripts/package-cef.sh 0.1.0 macos-arm64 ./dist

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CEF_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64) ARCH="x64" ;;
esac
case "$OS" in
  darwin) DEFAULT_PLATFORM="macos-${ARCH}" ;;
  linux) DEFAULT_PLATFORM="linux-${ARCH}" ;;
  *) DEFAULT_PLATFORM="${OS}-${ARCH}" ;;
esac

VERSION="${1:-${CEF_PLUGIN_VERSION:-0.1.0}}"
PLATFORM="${2:-$DEFAULT_PLATFORM}"
OUT_DIR="${3:-$CEF_ROOT/dist}"

mkdir -p "$OUT_DIR"
cd "$CEF_ROOT"

if [[ "$OS" == "darwin" ]]; then
  echo "==> Building & bundling herdr-pocket-cef.app (${VERSION}, ${PLATFORM})..."
  cargo run --bin bundle-cef -- --release "$CEF_ROOT/target/bundle"

  APP_BUNDLE="$CEF_ROOT/target/bundle/herdr-pocket-cef.app"
  if [[ ! -d "$APP_BUNDLE" ]]; then
    echo "ERROR: bundle-cef did not produce $APP_BUNDLE" >&2
    exit 1
  fi

  # Mark as LSUIElement accessory app so embedded CEF tabs do not spawn a duplicate Dock icon.
  PLIST="$APP_BUNDLE/Contents/Info.plist"
  if command -v /usr/libexec/PlistBuddy >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :LSUIElement true" "$PLIST" 2>/dev/null || \
      /usr/libexec/PlistBuddy -c "Add :LSUIElement bool true" "$PLIST"
  fi

  ARCHIVE="$OUT_DIR/herdr-pocket-cef-${VERSION}-${PLATFORM}.tar.gz"
  tar -C "$CEF_ROOT/target/bundle" -czf "$ARCHIVE" "herdr-pocket-cef.app"
  (cd "$OUT_DIR" && shasum -a 256 "$(basename "$ARCHIVE")" > SHA256SUMS)
  echo "==> Packaged $ARCHIVE ($(du -h "$ARCHIVE" | awk '{print $1}'))"
elif [[ "$OS" == "linux" ]]; then
  echo "==> Building & bundling herdr-pocket-cef (${VERSION}, ${PLATFORM})..."
  cargo run --bin bundle-cef -- --release "$CEF_ROOT/target/bundle"
  ARCHIVE="$OUT_DIR/herdr-pocket-cef-${VERSION}-${PLATFORM}.tar.gz"
  tar -C "$CEF_ROOT/target/bundle" -czf "$ARCHIVE" .
  (cd "$OUT_DIR" && sha256sum "$(basename "$ARCHIVE")" > SHA256SUMS)
  echo "==> Packaged $ARCHIVE"
else
  echo "Use PowerShell packaging on Windows (target/bundle -> zip)" >&2
  exit 1
fi
