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

# Pinned to a release, because the C API this binds to is not a stable contract:
# it is whatever lib/ happened to export at the commit we built. `main` is not
# buildable at the moment — its duckdb submodule is a 2.0 development snapshot
# whose C++ API has moved past the nanoarrow extension pinned beside it.
DUCKDB_WASM_REPO=https://github.com/duckdb/duckdb-wasm
DUCKDB_WASM_TAG=v1.33.0
DUCKDB_WASM_COMMIT=fa1d47b38ed0821cecab0bdc331c48abd0f2cc65
DUCKDB_COMMIT=d1dc88f950d456d72493df452dabdcd13aa413dd

if [[ ! -d "$DIR/.git" ]]; then
  echo "== clone $DUCKDB_WASM_REPO =="
  mkdir -p "$(dirname "$DIR")"
  git clone --depth 1 --branch "$DUCKDB_WASM_TAG" "$DUCKDB_WASM_REPO" "$DIR"
fi

cd "$DIR"

# The wasm build needs the engine and rapidjson (its own config parser).
# `submodules/arrow` is Apache Arrow C++, which nothing here links against —
# DuckDB's Arrow support goes through its own C data interface — and gtest,
# gflags and the benchmark suite are for the native library's tests.
echo "== submodules =="
git submodule update --init --depth 1 submodules/duckdb submodules/rapidjson submodules/benchmark

# `mvp` rather than `eh`: the wasm-EH build needs WebAssembly exception
# handling, and this module only has to run on one host, where JS-based
# exceptions (-sDISABLE_EXCEPTION_CATCHING=0) are the well-trodden path.
#
# `relsize` links with -DWASM_MIN_SIZE=1, which is the difference between a
# module that fits a Worker script and one that does not.
#
# CMAKE_POLICY_VERSION_MINIMUM is for rapidjson, whose CMakeLists predates
# cmake_minimum_required(3.5) and which CMake 4 refuses to configure otherwise.
echo "== build ($MODE/mvp) =="
CMAKE_POLICY_VERSION_MINIMUM=3.5 GEN=ninja CORES="${CORES:-$(sysctl -n hw.ncpu)}" \
  ./scripts/wasm_build_lib.sh "$MODE" mvp

BUNDLE="$DIR/packages/duckdb-wasm/src/bindings"
ls -l "$BUNDLE/duckdb-mvp.wasm" "$BUNDLE/duckdb-mvp.js"
shasum -a 256 "$BUNDLE/duckdb-mvp.wasm" "$BUNDLE/duckdb-mvp.js"

if [[ "$SYNC" == yes ]]; then
  DEST="$ROOT/src/duckdb-wasm"
  mkdir -p "$DEST"
  cp "$BUNDLE/duckdb-mvp.wasm" "$DEST/duckdb-mvp.wasm"
  # Upstream's glue assigns a global and then sets `module.exports`, which throws
  # under a bundler: the module namespace is not writable. Import it instead.
  python3 - "$BUNDLE/duckdb-mvp.js" "$DEST/duckdb-mvp.js" <<'EOF_PATCH'
import sys
src = open(sys.argv[1]).read()
tail = '''if (typeof exports === "object" && typeof module === "object") {
    module.exports = DuckDB;
    module.exports.default = DuckDB
} else if (typeof define === "function" && define["amd"]) define([], () => DuckDB);
'''
if tail in src:
    src = src.replace(tail, "export default DuckDB;\n")

# Emscripten sniffs for Node through `globalThis.process.versions.node`. A
# deployed Worker has that when the bundler enables `nodejs_compat` — which it
# does here, because this glue contains a dead `require("node:fs")` — and the
# Node branch then reads `__dirname`, which does not exist. This module is only
# ever instantiated in a Worker, so say so instead of guessing.
node = 'var ENVIRONMENT_IS_NODE = globalThis.process?.versions?.node && globalThis.process?.type != "renderer";'
if node in src:
    src = src.replace(node, "var ENVIRONMENT_IS_NODE = false;")
open(sys.argv[2], "w").write(src)
EOF_PATCH
  echo "== synced to src/duckdb-wasm =="
  echo "seed.data is not built here: see src/duckdb-wasm/README.md"
fi

cat <<EOF

Provenance for src/duckdb-wasm/README.md:
  duckdb-wasm  $DUCKDB_WASM_COMMIT ($DUCKDB_WASM_TAG)
  duckdb       $DUCKDB_COMMIT
  mode         $MODE/mvp (single-threaded, JS exceptions, FILESYSTEM=0)
EOF
