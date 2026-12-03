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
# Requirements: emcc on PATH (this was built with 6.0.13), cmake, ninja, ccache.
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

# Pinned to a commit rather than a tag, because there is no duckdb-wasm release
# that ships DuckDB 2.x: v1.33.0 is the last tag and it pins DuckDB 1.4.3. This
# commit of `main` pins the DuckDB 2.0.1 LTS release, which is what we want.
#
# 2.0.1 discontinued the `wasm_mvp` platform, so `base` (wasm_eh) is the only
# slim build left — see the 2.0.1 release notes. That is the module we ship.
DUCKDB_WASM_REPO=https://github.com/duckdb/duckdb-wasm
DUCKDB_WASM_TAG=main
DUCKDB_WASM_COMMIT=8963e7ae68274b5b9c184e8ff54ad47401a1db5c
DUCKDB_VERSION=v2.0.1
# The adapter repo (duckdb-nanoarrow) is a CMake shim, not a fork of the
# library; its own pin is patched to upstream nanoarrow's head by
# patches/duckdb/0013-nanoarrow-current-upstream.patch.
NANOARROW_COMMIT=6c2b508c2bc3d1fa94f5656788265890bb2c9ea2

if [[ ! -d "$DIR/.git" ]]; then
  echo "== clone $DUCKDB_WASM_REPO =="
  mkdir -p "$(dirname "$DIR")"
  git clone --depth 1 --branch "$DUCKDB_WASM_TAG" "$DUCKDB_WASM_REPO" "$DIR"
fi

# The commit, not the branch: `main` moves, and a build that silently follows it
# is a build nobody can reproduce.
if [[ -n "${DUCKDB_WASM_COMMIT:-}" ]]; then
  git -C "$DIR" fetch --depth 1 -q origin "$DUCKDB_WASM_COMMIT"
  git -C "$DIR" checkout -q "$DUCKDB_WASM_COMMIT"
fi

cd "$DIR"

# The wasm build needs the engine and rapidjson (its own config parser).
# `submodules/arrow` is Apache Arrow C++, which nothing here links against —
# DuckDB's Arrow support goes through its own C data interface — and gtest,
# gflags and the benchmark suite are for the native library's tests.
echo "== submodules =="
# Only the ones that are missing. A tree that has already been built carries the
# durelate patches, and `git submodule update` refuses to check out over them —
# so an unconditional update turns the second build into a failure. That is the
# common case, not the rare one.
for submodule in submodules/duckdb submodules/duckdb-nanoarrow submodules/rapidjson \
                 submodules/spdlog submodules/benchmark; do
  if [ -d "$submodule" ] && [ -n "$(ls -A "$submodule" 2>/dev/null)" ]; then
    continue
  fi
  echo "  init $submodule"
  git submodule update --init --depth 1 "$submodule"
done

# The two patches that make this tree build DuckDB 2.0.1 and ship it in a
# Worker. They are the whole set: 2.0.1 needs no changes to DuckDB core, unlike
# 1.4 (see patches/duckdb/obsolete-1.4/ for what that cost).
for patch in "$ROOT"/patches/duckdb/00*.patch; do
  echo "== apply $(basename "$patch") =="
  git apply --whitespace=nowarn "$patch" 2>/dev/null || {
    echo "  (already applied or conflicts: $patch)" >&2
  }
done
git -C submodules/duckdb-nanoarrow apply --whitespace=nowarn \
  "$ROOT"/patches/duckdb/0013-nanoarrow-current-upstream.patch 2>/dev/null || true

# `base` (wasm_eh) rather than `threads`: a Worker has no shared memory and no
# threads, and 2.0.1 discontinued the `mvp` platform outright, so wasm_eh is the
# only slim build left. It needs WebAssembly exception handling, which workerd
# has.
#
# `relsize` links with -DWASM_MIN_SIZE=1, which is the difference between a
# module that fits a Worker script and one that does not.
#
# CMAKE_POLICY_VERSION_MINIMUM is for rapidjson, whose CMakeLists predates
# cmake_minimum_required(3.5) and which CMake 4 refuses to configure otherwise.
echo "== build ($MODE/base) =="
# OVERRIDE_GIT_DESCRIBE is what makes `SELECT version()` answer v2.0.1: the
# version comes from git describe, and a shallow checkout of a commit does not
# describe as the tag it is.
CMAKE_POLICY_VERSION_MINIMUM=3.5 GEN=ninja CORES="${CORES:-$(sysctl -n hw.ncpu)}" \
  OVERRIDE_GIT_DESCRIBE="$DUCKDB_VERSION" \
  ./scripts/wasm_build_lib.sh "$MODE" base

BUNDLE="$DIR/packages/duckdb-wasm/src/bindings"
ls -l "$BUNDLE/duckdb-base.wasm" "$BUNDLE/duckdb-base.js"
shasum -a 256 "$BUNDLE/duckdb-base.wasm" "$BUNDLE/duckdb-base.js"

# Quack is part of the build. The committed module has it linked, and a module
# without it is a module that cannot attach a peer, so a missing checkout is an
# error rather than a quiet downgrade.
if [[ -z "${DUCKDB_QUACK_DIR:-}" ]]; then
  for candidate in "$HOME/src/duckdb-quack" "$ROOT/../duckdb-quack"; do
    if [[ -d "$candidate/src" ]]; then
      DUCKDB_QUACK_DIR="$candidate"
      break
    fi
  done
fi
if [[ -z "${DUCKDB_QUACK_DIR:-}" || ! -d "$DUCKDB_QUACK_DIR/src" ]]; then
  echo "error: duckdb-quack not found. Clone it and apply patches/quack/:" >&2
  echo "  git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack" >&2
  echo "  git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1" >&2
  echo "  git -C ~/src/duckdb-quack apply $ROOT/patches/quack/0002-client-only-and-server-seam.patch" >&2
  exit 1
fi
echo "== quack: $DUCKDB_QUACK_DIR =="
export DUCKDB_QUACK_DIR

# Relate is part of the build for the same reason, and by the same rule: without
# it `cypher()` does not exist, and a DuckDB graph cannot run a statement against
# a graph.
if [[ -z "${DUCKDB_RELATE_DIR:-}" ]]; then
  for candidate in "$HOME/src/duckdb-relate" "$ROOT/../duckdb-relate"; do
    if [[ -d "$candidate/src" ]]; then
      DUCKDB_RELATE_DIR="$candidate"
      break
    fi
  done
fi
if [[ -z "${DUCKDB_RELATE_DIR:-}" || ! -d "$DUCKDB_RELATE_DIR/src" ]]; then
  echo "error: duckdb-relate not found. Clone it beside this repo:" >&2
  echo "  git clone --recurse-submodules git@github.com:mirrir0/duckdb-relate.git $ROOT/../duckdb-relate" >&2
  exit 1
fi
echo "== relate: $DUCKDB_RELATE_DIR =="
export DUCKDB_RELATE_DIR

if [[ "$SYNC" == yes ]]; then
  DEST="$ROOT/src/duckdb-wasm"
  mkdir -p "$DEST"
  cp "$BUNDLE/duckdb-base.wasm" "$DEST/duckdb-base.wasm"
  # Upstream's glue assigns a global and then sets `module.exports`, which throws
  # under a bundler: the module namespace is not writable. Import it instead.
  python3 - "$BUNDLE/duckdb-base.js" "$DEST/duckdb-base.js" <<'EOF_PATCH'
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
  duckdb       $DUCKDB_VERSION
  nanoarrow    $NANOARROW_COMMIT (upstream, via the duckdb-nanoarrow adapter)
  mode         $MODE/base (wasm_eh; wasm_mvp was discontinued in 2.0.1)
EOF
