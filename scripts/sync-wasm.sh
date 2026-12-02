#!/usr/bin/env bash
# Vendor the upstream Relate WASM bundle into the Worker's source tree.
#
# Alchemy uploads an imported `.wasm` as its own `CompiledWasm` module, so the
# bundle has to live next to the entry module — it cannot be read from the
# relate checkout at deploy time.
#
# Build the bundle first:
#   cd relate && bash scripts/build-wasm.sh --mode release
#
# Usage: bash scripts/sync-wasm.sh [--mode dev|release]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/relate/surfaces/relate-wasm/pkg"
DEST="$ROOT/src/relate-wasm"

if [[ ! -f "$SRC/relate_bg.wasm" ]]; then
  echo "missing $SRC/relate_bg.wasm — build it first:" >&2
  echo "  cd relate && bash scripts/build-wasm.sh --mode release" >&2
  exit 1
fi

rm -rf "$DEST"
mkdir -p "$DEST"

cp "$SRC/relate.js" "$DEST/relate.js"
cp "$SRC/relate.d.ts" "$DEST/relate.d.ts"
cp "$SRC/relate_bg.wasm" "$DEST/relate_bg.wasm"
cp "$SRC/relate_bg.wasm.d.ts" "$DEST/relate_bg.wasm.d.ts"
cp "$SRC/trap.js" "$DEST/trap.js"
cp "$SRC/trap.d.ts" "$DEST/trap.d.ts"
cp -R "$SRC/snippets" "$DEST/snippets"

size=$(wc -c < "$DEST/relate_bg.wasm" | tr -d ' ')
echo "[sync-wasm] vendored $(find "$DEST" -type f | wc -l | tr -d ' ') files, wasm ${size} bytes"
echo "[sync-wasm] tip: 'release' is ~4.3 MB, 'dev' is ~13 MB — deploy the release build"

# Re-record the bundle hashes and re-check the shim contract. A contract
# failure here is the whole point of the check: the shim implements a browser
# API this bundle calls, and it is not ours to change silently.
node "$ROOT/scripts/verify-wasm.mjs" --update >/dev/null
if ! node "$ROOT/scripts/verify-wasm.mjs"; then
  echo "" >&2
  echo "[sync-wasm] the vendored bundle no longer matches src/opfs-shim.ts." >&2
  echo "[sync-wasm] read docs/OPFS-SHIM.md §7 before going further." >&2
  exit 1
fi
