# Engines

durelate is a host. It owns identity, credentials, caps, audit, snapshots, the
queue, and the wire. An **engine** owns a query language and the bytes it stores
them in. Two ship today:

| | `relate` | `sqlite` |
|---|---|---|
| dialect | `cypher` | `sql` |
| what it is | Relate's wasm build, vendored and patched | the Durable Object's own SQLite |
| storage | `opfs://<id>` through the OPFS shim, chunked into `ctx.storage.sql` | `ctx.storage.sql` directly |
| snapshot | `DRLI1` | `SQLITE1` (structured dump: DDL + rows) |
| schema shape | `graph` — element types, labels, constraints | `relational` — tables, columns, indexes, keys |
| managed transactions | yes | **no** (see below) |
| parameters | named (`{"n": 1}`) | positional (`[1]`) |
| fold | WAL checkpoint + slot reclaim | nothing to fold |
| bundle cost | 8.2 MB wasm (3.1 MB gzip) | none |

The default is `relate`, which is what every graph created before the host had
a second engine already is. The engine is fixed at creation: it decides the
store's format, the dialect and the snapshot, so changing it later is a new
graph, not an update.

## The contract

`src/engines/types.ts` is the whole of it. The load-bearing decision is that it
is **synchronous**:

```ts
query(statement, params, options): EngineResult
script(statement, params, options): EngineResult[]
txBegin / txQuery / txCommit / txRollback / txCloseAll
checkpoint() / storageBytes() / schema() / exportImage() / importImage() / close()
```

A Durable Object's storage is synchronous, a request must not interleave with
itself while a statement runs, and every engine hosted so far is a synchronous
library. An engine that needs to `await` mid-query cannot be hosted here: it
needs its own Worker in front of an execution context the runtime can terminate,
because there is no way to keep a single-writer guarantee across a suspension
point.

Everything else is a **declared capability** rather than an assumption:

```ts
descriptor = { kind, dialect, version, snapshotFormat, transactions }
```

`transactions: false` is not a stub. `state.storage.sql` refuses explicit
`BEGIN`/`SAVEPOINT` outright — its message says to use
`state.storage.transaction()` — and the only transactional API it offers is a
*synchronous callback*. A managed transaction has to stay open while an HTTP
request returns, which a callback scope cannot do. The host answers `501` and
says so, instead of accepting the call and quietly making it non-atomic.

## What the host guarantees an engine

- **One writer.** Every engine call runs on the object's queue, so an import
  cannot land between a statement and its audit entry.
- **A trap is a 5xx, an engine error is data.** A failure with a code is
  returned; a panic that poisons the instance resets the object.
- **Caps are applied to the result, not trusted to the engine** — `maxRows`,
  envelope bytes, body bytes, import bytes.
- **Credentials never reach the engine.** The DO authenticates before it opens
  one.
- **A pre-image before anything destructive.** Import, wipe and destroy archive
  first, so all three are reversible until the image is purged.

## Adding an engine

1. Implement `GraphEngine` in `src/engines/<kind>.ts`, with a `descriptor`.
2. Register it in `src/engines/index.ts` and add the kind to `ENGINE_KINDS`.
3. Its `snapshotFormat` is its own: the host never parses a snapshot body.
4. Its schema document extends `SourceDocumentBase` and sets `shape`.
5. Add its error codes. Neo4j's namespace is the wire's, but an engine may use
   its own (`SQLite.Error.NoSuchTable`) — clients switch on the string.
6. Test it twice: `test/workerd` for behaviour, `test/blackbox` for the wire.

Nothing in `graph-do.ts` learns the engine's name.

## PGlite: measured, and not hostable today

PGlite was the obvious second engine: Postgres compiled to wasm, in-process,
single-threaded — the same shape as Relate. It does not run in a Worker, and the
reason is not storage.

```
CompileError: WebAssembly.Module(): Wasm code generation disallowed by embedder
  at convertJsFunctionToWasm (pglite.js)
  at addFunction
  at onRuntimeInitialized
```

Emscripten's `addFunction` falls back to `convertJsFunctionToWasm`, which builds
a **new wasm module at runtime** (`new WebAssembly.Module(bytes)`) to wrap a JS
function as a table entry. PGlite does this during initialisation. workerd
forbids runtime wasm compilation, so the engine cannot start — before any
statement runs, before storage is touched.

Two things are worth recording, because they are the parts people assume are
hard and they are not:

- **The storage side would have worked.** PGlite's OPFS-AHP filesystem is a pool
  of `createSyncAccessHandle`s plus a state file, using the six synchronous
  methods (`read`, `write`, `truncate`, `flush`, `getSize`, `close`). That is
  precisely what `src/opfs-shim.ts` already implements for Relate's `opfs://`
  store, because both engines are "fully synchronous wasm that cannot await
  during a query" and both therefore need a synchronous file layer over
  `ctx.storage.sql`. The shim would have needed directory iteration, not a
  rewrite.
- **The bundle would have fit, barely.** `pglite.wasm` is 3.4 MB gzipped,
  `initdb.wasm` 0.13 MB, `pglite.data` 1.85 MB: 5.4 MB against Relate's 3.1 MB,
  inside the 10 MB compressed script limit — but with no room for much else,
  which argues for one Worker per engine family rather than both in one script.

Escape hatches, in order of cost:

1. **Precompile the trampolines.** Only *compilation* is forbidden; runtime
   *instantiation* is allowed. `convertJsFunctionToWasm` builds a fixed
   byte sequence per signature, so the stubs could be compiled at build time and
   instantiated per JS function (`new WebAssembly.Instance(stub, { e: { f: fn } })`).
   That is a patch to minified Emscripten glue, on every PGlite upgrade — a
   different risk class from the four Rust patches in `patches/`, and it would
   need its own verifier.
2. **Run it somewhere with a full wasm runtime** — a Container, or a Worker
   Loader sandbox. That costs the synchronous storage model: a sandbox cannot
   reach `ctx.storage.sql`, so every statement becomes export → run → import.

Until one of those lands, a `sql` graph is SQLite — which needs no bundle, no
cold start beyond the object's own, and no patch.

## The limit that applies to both

A statement budget is enforced inline, at the engine's cancellation points,
against a host clock. On Cloudflare **time is frozen for the duration of a
request**, so neither `Date.now()` nor `performance.now()` advances inside a
CPU-bound statement: a 1 ms budget on a million-row query cancels in 48 ms in
`workerd` under test and runs to completion on a deployed Worker. The real bound
there is the platform's CPU limit, which resets the isolate. See the README's
limits; the honest fix is an execution context the runtime can terminate, which
is the same trade as PGlite's escape hatch 2.
