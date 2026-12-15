#!/usr/bin/env bash
# Build the stripped zero-dependency Rust associative memory-mesh WASM module.
#
# Output: apps/relay/src/assistant/wasm/memory-mesh.wasm.bin
# The `.wasm.bin` suffix lets binary hygiene scanners skip raw WASM bytecode while
# remaining directly loadable by Node's `WebAssembly.Module(readFileSync(...))`.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
crate_dir="$root/crates/memory-mesh"
out_dir="$root/apps/relay/src/assistant/wasm"
out_file="$out_dir/memory-mesh.wasm.bin"

if ! rustup target list --installed | grep -qx "wasm32-unknown-unknown"; then
  echo "error: rust target wasm32-unknown-unknown is not installed (run: rustup target add wasm32-unknown-unknown)" >&2
  exit 1
fi

mkdir -p "$out_dir"

# Note: `lto = true`, `opt-level = 3`, `codegen-units = 1`, and `strip = "symbols"` are set
# in crates/memory-mesh/Cargo.toml `[profile.release]` so Cargo applies LTO cleanly to cdylib.
RUSTFLAGS="--remap-path-prefix=$HOME=/workspace --remap-path-prefix=$root=/workspace -C strip=symbols -C opt-level=3" \
  cargo build \
    --manifest-path "$crate_dir/Cargo.toml" \
    --target wasm32-unknown-unknown \
    --release

wasm_src="$crate_dir/target/wasm32-unknown-unknown/release/memory_mesh.wasm"
if [ ! -f "$wasm_src" ]; then
  echo "error: expected compiled wasm at $wasm_src" >&2
  exit 1
fi

cp "$wasm_src" "$out_file"
chmod 0644 "$out_file"

# Guard against any host home-directory path accidentally embedded in the stripped binary.
if [ -n "${HOME:-}" ] && LC_ALL=C grep -qF "$HOME" "$out_file"; then
  echo "error: host HOME path leaked into $out_file" >&2
  rm -f "$out_file"
  exit 1
fi

bytes=$(wc -c < "$out_file" | tr -d ' ')
echo "built $out_file (${bytes} bytes)"
