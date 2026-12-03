# DuckDB, built for a Worker

`duckdb-mvp.wasm` is DuckDB's C API for the web (`lib/` in duckdb-wasm),
compiled by `scripts/duckdb-build.sh` from the sources below. `duckdb-mvp.js` is
emscripten's glue for it, with upstream's CommonJS/AMD tail replaced by
`export default DuckDB;` so it can be imported as an ES module. Upstream emits a
script that assigns a global and then sets `module.exports`, and the latter
throws under a bundler (`Cannot set property default of [object Module] which
has only a getter`) — the module namespace is not writable.

| | |
|---|---|
| duckdb-wasm | `v1.33.0` (`fa1d47b38ed0821cecab0bdc331c48abd0f2cc65`) |
| duckdb | `d1dc88f950d456d72493df452dabdcd13aa413dd` |
| emscripten | `6.0.13` (upstream CI pins `6.0.9`) |
| mode | `relsize` / `mvp` — `-Oz`, single-threaded, JS exceptions, `FILESYSTEM=0` |
| size | 26.5 MB raw, 6.28 MB gzipped (npm's `duckdb-mvp.wasm` is 41.3 MB / 9.26 MB) |
| seed | `seed.data` — a blank database written by DuckDB 1.4.1 (storage v0.10.2), 12 KB |

`seed.data` exists because DuckDB's wasm build cannot create a file: it has no
emscripten filesystem behind it (`FILESYSTEM=0`), so a database path that does
not exist fails to open rather than being initialised. Every new graph starts
from a copy of that blank database, and `scripts/duckdb-build.sh` regenerates it
with `python3 -m pip install duckdb==1.4.1`:

```python
import duckdb
c = duckdb.connect("seed.data")
c.execute("CHECKPOINT")
c.close()
```

The version matters: a database file carries a storage version (v0.10.2 for
DuckDB 1.4.x) and DuckDB refuses to open one from a newer release.

## Why not the npm package

`@duckdb/duckdb-wasm` cannot run here, and the reason is not a version: every
build of it runs the database **behind a Web Worker**. The entry point spawns a
worker, posts it a message and awaits the reply. Under workerd the reply never
comes, so the await hangs — which is why this looked like a wasm instantiation
problem for a long time. The `blocking` builds skip the worker but still fetch
the module relative to `import.meta.url` and branch on `process.platform`,
neither of which exists in a Worker.

Building it ourselves gives us three things the package cannot: no worker, no
fetch (the module arrives as a `WebAssembly.Module` binding and is instantiated
with it), and 3 MB less to download.

## What works, and what does not

`src/duckdb-wasm/bindings.ts` drives the module in-thread: `open`, `query`
(Arrow IPC out), SQL errors as messages, and a filesystem shim in which DuckDB
reads and writes the database through the host's own map of buffers.

Durability does not work yet, and the reason is specific: this build keeps the
database's blocks in the write-ahead log — `pragma_database_size()` reports
`total_blocks: 0` — and neither `CHECKPOINT`, `PRAGMA force_checkpoint`, nor a
destroy/reopen cycle makes DuckDB write the file. A snapshot of the file set
therefore restores empty. `test/workerd/duckdb.test.ts` has the round-trip test
skipped rather than quietly passing over it.

Cost of the module in the test suite: bundling it takes the vitest transform
about five minutes, because the 26 MB binary is inlined per run. That is why the
DuckDB test file is worth keeping separate from the rest of the suite.

## Patches

Applied by `scripts/duckdb-build.sh` from `patches/duckdb/`:

1. `0001-trim-wasm-extensions.patch` — drops parquet, icu, tpcds and tpch from
   the extension list. Each is more wasm in a module that competes with a
   Worker's script limit, and parquet pulls in thrift.
2. `0002-thrift-enum-iterator-equality.patch` — thrift's `TEnumIterator` defines
   `!=` but not `==`, and libc++ 21 stopped inferring one from the other, so
   `std::map`'s range insert no longer compiles against it.
3. `0003-emscripten-macro.patch` — emscripten 6.0.13 dropped the bare
   `EMSCRIPTEN` macro (only `__EMSCRIPTEN__` remains), and `lib/` guards its
   Node-only filesystem shim with `#ifdef EMSCRIPTEN`. Without the patch the
   Node shim compiles against the wasm target and fails — and, worse,
   `environment.h` decides `Environment::WEB` vs `NATIVE` the same way, so the
   module compiled as a native build and reached for a filesystem that is not
   there.
4. `0004-emscripten-6-runtime-methods.patch` — emscripten 6 removed
   `createDyncallWrapper` (naming a symbol that no longer exists in
   `EXPORTED_RUNTIME_METHODS` is a hard link error) and `HEAPU8` has to be
   exported for the host to read the C API's response struct.
5. `0005-sched-getcpu-stub.patch` — DuckDB sizes its thread pool with
   `sched_getcpu()`, which does not exist here; without a stub the symbol is
   undefined at link and emscripten's stub aborts the module on first use.
6. `0006-duckdb-emscripten-macro.patch` — the same dropped `EMSCRIPTEN` macro,
   inside DuckDB's `task_scheduler.cpp`, which otherwise calls `sched_getcpu`
   on a platform that has no scheduler.

## Licence

DuckDB is MIT licensed. This directory is a build of it, not a modification of
its source; the patches above live in `patches/duckdb/` and are applied to a
checkout, never to the vendored artifact.
