#!/usr/bin/env bash
# Build DuckDB's wasm module from source, the way a Worker can actually load it.
#
# The npm package is not usable here, and not because of a version: every
# `@duckdb/duckdb-wasm` build runs the database behind a Web Worker, so the
# entry point spawns a worker, posts it a message and awaits a reply. Under
# workerd that reply never arrives, and the await hangs forever — a hang, not an
# error, which is why it looked like a wasm problem for a long time. The
# `blocking` builds skip the worker but still fetch the module relative to
# `import.meta.url` and branch on `process.platform`, neither of which exists in
# a Worker.
#
# So we compile the module ourselves and drive it in-thread through the C API
# DuckDB already exposes for wasm (`duckdb_web_*` in lib/). The result is one
# `.wasm` plus emscripten's glue, instantiated with `wasmBinary` handed over
# directly: no fetch, no worker, no Node branches.
#
# Requirements: emcc on PATH (the upstream CI image pins emsdk 6.0.9; this was
# built with 6.0.13), cmake, ninja, ccache, js-beautify.
#
# Usage: bash scripts/duckdb-build.sh [--dir DIR] [--mode relsize|relperf] [--sync]
#   --sync   copy the built artifacts into src/duckdb-wasm/ afterwards
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="${DUCKDB_BUILD_DIR:-$HOME/src/duckdb-wasm}"
MODE=relsize
SYNC=no

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) DIR="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --sync) SYNC=yes; shift ;;
    *) echo "unknown flag $1" >&2; exit 2 ;;
  esac
done

# Pinned, because the C API this binds to is not a stable contract: it is
# whatever lib/ happened to export at the commit we built.
DUCKDB_WASM_REPO=https://github.com/duckdb/duckdb-wasm
DUCKDB_WASM_COMMIT=8963e7ae68274b5b9c184e8ff54ad47401a1db5c
DUCKDB_COMMIT=8d78114e
NANOARROW_COMMIT=8f9b4434ef037c421a95e07d1b955fa41d832daf

if [[ ! -d "$DIR/.git" ]]; then
  echo "== clone $DUCKDB_WASM_REPO =="
  mkdir -p "$(dirname "$DIR")"
  git clone --depth 1 "$DUCKDB_WASM_REPO" "$DIR"
fi

cd "$DIR"

# The wasm build needs the engine, the Arrow bridge and rapidjson. gtest, gflags
# and the benchmark suite are for the native library's tests and never link into
# the wasm module, so they are not checked out.
echo "== submodules =="
git submodule update --init --depth 1 \
  submodules/duckdb submodules/duckdb-nanoarrow submodules/rapidjson submodules/benchmark

echo "== patches =="
# Applied to the nanoarrow extension: its IPC body compression wants liblz4 and
# libzstd built for wasm, which upstream gets from vcpkg. Two more wasm
# dependencies for a feature nothing here asks for is not a trade worth making.
for patch in "$ROOT"/patches/duckdb/*.patch; do
  [[ -e "$patch" ]] || continue
  if git -C submodules/duckdb-nanoarrow apply --check "$patch" 2>/dev/null; then
    git -C submodules/duckdb-nanoarrow apply "$patch"
    echo "applied $(basename "$patch")"
  else
    echo "already applied or conflicting: $(basename "$patch")"
  fi
done

# `relsize` links with -DWASM_MIN_SIZE=1, which is the difference between a
# module that fits a Worker script and one that does not.
echo "== build ($MODE/base) =="
GEN=ninja CORES="${CORES:-$(sysctl -n hw.ncpu)}" \
  ./scripts/wasm_build_lib.sh "$MODE" base

BUNDLE="$DIR/packages/duckdb-wasm/src/bindings"
ls -l "$BUNDLE/duckdb-base.wasm" "$BUNDLE/duckdb-base.js"
shasum -a 256 "$BUNDLE/duckdb-base.wasm" "$BUNDLE/duckdb-base.js"

if [[ "$SYNC" == yes ]]; then
  DEST="$ROOT/src/duckdb-wasm"
  rm -rf "$DEST"
  mkdir -p "$DEST"
  cp "$BUNDLE/duckdb-base.wasm" "$DEST/duckdb-base.wasm"
  cp "$BUNDLE/duckdb-base.js" "$DEST/duckdb-base.js"
  echo "== synced to src/duckdb-wasm =="
fi

cat <<EOF

Provenance for src/duckdb-wasm/README.md:
  duckdb-wasm  $DUCKDB_WASM_COMMIT
  duckdb       $DUCKDB_COMMIT
  nanoarrow    $NANOARROW_COMMIT
  mode         $MODE/base (single-threaded, -fwasm-exceptions, FILESYSTEM=0)
EOF
