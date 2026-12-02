# Vendored PGlite assets

Pinned by `manifest.json`; verified at build time against its `wasmSha256`.

| file | source | why |
|---|---|---|
| `pglite.wasm` | a **64 MiB-initial-memory rebuild** of PGlite 0.5.8, built from the commits in `manifest.json` with the builder image it pins. This copy came from [postgres-please](https://github.com/southpolesteve/postgres-please)'s `engine/` directory, which is the project that showed this is possible at all. | Stock PGlite imports a memory of at least 128 MiB; a Durable Object has 128 MB for everything. |
| `initdb.wasm`, `pglite.data` | `@electric-sql/pglite@0.5.8` (npm) | `initdb` never runs at runtime (it execs `postgres -V`); they are kept so a future rebuild has them, and `pglite.data` is the filesystem bundle PGlite expects. |
| `seed.data` | `scripts/pglite-seed.mjs` | A blank cluster as a gzipped `PGFS1` image: the object restores it on first open. Regenerate with `node scripts/pglite-seed.mjs`. |
| `callback-1.wasm`, `callback-2.wasm` | `scripts/pglite-callbacks.mjs` | Emscripten's `addFunction` trampolines, precompiled because Workers forbid compiling wasm at runtime. |

To rebuild the engine itself, follow `manifest.json`'s commits and builder image;
the only flag change from upstream is `-sINITIAL_MEMORY=64MB`.

Licences: PostgreSQL (`POSTGRES-LICENSE`) and PGlite (`PGLITE-LICENSE`) ship
beside this file.
