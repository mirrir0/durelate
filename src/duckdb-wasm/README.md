# DuckDB, built for a Worker

`duckdb-mvp.wasm` is DuckDB's C API for the web (`lib/` in duckdb-wasm),
compiled by `scripts/duckdb-build.sh` from the sources below. `duckdb-mvp.js` is
emscripten's glue for it, with one line appended (`export default DuckDB;`) so it
can be imported as an ES module — upstream emits a script that assigns a global.

| | |
|---|---|
| duckdb-wasm | `v1.33.0` (`fa1d47b38ed0821cecab0bdc331c48abd0f2cc65`) |
| duckdb | `d1dc88f950d456d72493df452dabdcd13aa413dd` |
| emscripten | `6.0.13` (upstream CI pins `6.0.9`) |
| mode | `relsize` / `mvp` — `-Oz`, single-threaded, JS exceptions, `FILESYSTEM=0` |
| size | 26.5 MB raw, 6.27 MB gzipped (npm's `duckdb-mvp.wasm` is 41.3 MB / 9.26 MB) |
| sha256 | `0884132543640351efdd20a41c48bc94e466f14cb3b25bef01dad55940004639` |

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
   Node shim compiles against the wasm target and fails.
4. `0004-drop-createDyncallWrapper.patch` — emscripten 6 removed that runtime
   method, and `EXPORTED_RUNTIME_METHODS` naming a symbol that no longer exists
   is a hard link error.

## Licence

DuckDB is MIT licensed. This directory is a build of it, not a modification of
its source; the patches above live in `patches/duckdb/` and are applied to a
checkout, never to the vendored artifact.
