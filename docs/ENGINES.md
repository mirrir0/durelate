# Engines

durelate is a host. It owns identity, credentials, caps, audit, snapshots, the
queue, and the wire. An **engine** owns a query language and the bytes it stores
them in. Four ship — how each is created and what it does on first open is in
the README's [Engines](../README.md#engines) section; this document
is the contract behind it.

| | `relate` | `pglite` | `sqlite` | `duckdb` |
|---|---|---|---|---|
| dialect | `cypher` | `postgres` | `sqlite` | `duckdb` |
| what it is | Relate's wasm build, vendored and patched | **PostgreSQL 18 compiled to wasm**, in the object | the Durable Object's own storage, as a SQL source |
| storage | `opfs://<id>` through the OPFS shim, chunked into `ctx.storage.sql` | a POSIX filesystem in `ctx.storage.sql`, 8 KiB pages | `ctx.storage.sql` directly |
| snapshot | `DRLI1` | `PGDATA1` (gzipped `PGFS1`: a header per file, then its bytes) | `SQLITE1` (structured dump: DDL + rows) | `DUCKDB1` (length-prefixed container of the database file) |
| schema shape | `graph` — element types, labels, constraints | `relational`, from `information_schema` | `relational` — tables, columns, indexes, keys |
| managed transactions | yes | yes — real `BEGIN`/`COMMIT` | **no** (see below) | yes |
| restore in place | yes | **no** (see below) | yes | yes — the module is reused, only the connection and images are replaced |
| mount a peer's snapshot | no | no | no | **yes** — `ATTACH`, read-only or writable with write-back |
| link a live peer | no | no | no | **yes** — `ATTACH ':memory:'` plus a relation fetched per statement |
| apply a change set | **yes** — `SET`/`DELETE` by element id | **yes** — one transaction | **yes** — one statement at a time | **yes** — `?` placeholders |
| publish a relation | **yes** — node and relationship types | **yes** — tables | **yes** — tables | **yes** — tables |
| parameters | named (`{"n": 1}`) | positional (`[1]`, `$1` in the SQL) | positional (`[1]`) |
| fold | WAL checkpoint + slot reclaim | `CHECKPOINT` | nothing to fold |
| bundle cost | 8.2 MB wasm (3.1 MB gzip) | 10.1 MB wasm + 4.5 MB seed + 0.4 MB initdb (compressed: ~7 MB) | none | 26.5 MB wasm (6.3 MB gzip) + 12 KB seed |
| cold boot | ~200 ms | ~1–4 s | instant | ~150 ms |

The default is `relate`, which is what every graph created before the host
learned any other engine already is. The engine is fixed at creation: it decides the
store's format, the dialect and the snapshot, so changing it later is a new
graph, not an update.

## The contract

`src/engines/types.ts` is the whole of it. The load-bearing decision is that it
is **asynchronous**, and that the object's one queue is what makes that safe:

```ts
query(statement, params, options): EngineResult
script(statement, params, options): EngineResult[]
txBegin / txQuery / txCommit / txRollback / txCloseAll
checkpoint() / storageBytes() / schema() / exportImage() / importImage() / close()
attach?(name, bytes, {readOnly}) / flush?(name) / detach?(name) / attached?()
relation?(name, {limit})
catalog?(alias) / load?(alias, relation) / unload?(alias) / loaded?(alias, relation)
apply?(name, columns, key, changes)
```

An engine may suspend mid-statement — PGlite does, because its filesystem
callbacks are promises — and the host guarantees it will not interleave another
engine operation while it is suspended. Single-writer is the queue's job, not
the engine's. That is why the interface is async and why `fetch` serialises
every engine-touching request behind the previous one.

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

`restore: "restart"` is the same kind of declaration. PGlite's wasm memory is
not released by `close()`, and two 64 MiB instances do not fit in a 128 MB
object, so a restored cluster cannot be loaded beside a running one. The host
answers `501` for an in-place restore and the snapshot stays an archive — it is
downloadable, and it is what a future "create a graph from a snapshot" would
read. Relate and SQLite restore in place, because their storage is the object's
own tables and needs no second engine.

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

## One Worker per engine family

The engines do not share a script. `alchemy.run.ts` deploys `durelate-relate`,
`durelate-pglite`, `durelate-sqlite` (and `durelate-duckdb` when it lands), each
hosting a `Graph` Durable Object and registering exactly one engine; the control
plane binds each `Graph` class **across scripts** and routes by the graph's
engine, which it caches per isolate because it never changes.

The reason is the wasm. Relate is 3.1 MB gzipped, PGlite 9.5 MB of assets,
DuckDB 9.3 MB of module — and a Worker script is measured as one bundle, so
co-hosting them makes every engine pay for every other engine's download and
cold start, and DuckDB does not fit beside them at all.

`src/workers/all.ts` registers every engine in one script. That is what
`wrangler dev` and the test suite run: same code, same routing, one namespace
instead of four, so local development does not need five bindings. The control
plane falls back to `GRAPH` when the per-engine bindings are absent.

One trap worth knowing, because it silently defeats the split: a **re-export is
a runtime import**. `src/engines/index.ts` must not `export * from "./pglite.ts"`
— doing so pulls every engine's wasm into every Worker's bundle while the code
still looks modular. Workers import the engine they host, directly.

The split is also why a federation has to name the peer's engine. An object is
given the namespaces bound to the Worker that hosts it and nothing else, so a
DuckDB object reaching a `relate` peer needs `GRAPH_RELATE` in *its* Worker's
env — which is the one place an engine Worker is given bindings to the others.
Two ways to get that wrong, both of which fail only when deployed:

* passing a plain `{ className, scriptName }` object instead of
  `Cloudflare.DurableObject(...)` emits a **JSON binding**, so the object finds a
  literal where it expected a namespace and `idFromName` is not a function;
* naming the engine at the peer but not binding its namespace leaves the object
  with `env.GRAPH` — its own script — and a link that reaches the wrong store.

## Adding an engine

1. Implement `GraphEngine` in `src/engines/<kind>.ts`, with a `descriptor`.
2. Register it in `src/engines/index.ts` and add the kind to `ENGINE_KINDS`.
3. Its `snapshotFormat` is its own: the host never parses a snapshot body.
4. Its schema document extends `SourceDocumentBase` and sets `shape`.
5. Add its error codes. Neo4j's namespace is the wire's, but an engine may use
   its own (`SQLite.Error.NoSuchTable`) — clients switch on the string.
6. Test it twice: `test/workerd` for behaviour, `test/blackbox` for the wire.

Nothing in `graph-do.ts` learns the engine's name.

## PGlite: how it runs here

PostgreSQL 18.3, compiled to wasm, executing SQL inside the Durable Object. Three
things had to be true, and none of them is storage:

1. **Emscripten's runtime code generation is precompiled.** Workers forbid
   `new WebAssembly.Module`, and Emscripten's `addFunction` uses exactly that to
   wrap a JS callback as a wasm table entry — PGlite calls it while
   initialising, so it aborted before running a statement. Only *compilation* is
   forbidden; instantiation is not. `scripts/pglite-callbacks.mjs` compiles the
   two trampolines at build time, and `installCallbacks` instantiates one per
   callback in a `preRun` hook. This is the same trick
   [postgres-please](https://github.com/southpolesteve/postgres-please) uses, and
   that repository is what proved it works.

2. **`initdb` runs at build time.** It execs `postgres -V` to check versions, and
   a Worker has no processes to exec. `scripts/pglite-seed.mjs` initialises a
   blank cluster in Node and ships it as a gzipped image; the object restores it
   on first open.

3. **The engine is built for a smaller heap.** Stock PGlite imports a memory of
   at least 128 MiB, which is the whole object. The vendored build asks for
   64 MiB — `src/pglite-wasm/manifest.json` pins the source commits, the builder
   image and the checksum.

The filesystem is `src/engines/pglite-fs.ts`: a POSIX surface over two tables
(`pglite_files`, `pglite_pages`, 8 KiB pages) implementing PGlite's
`BaseFilesystem`. Pages rather than whole files because Postgres writes WAL in
8 KiB records and fsyncs constantly.

Two things about that surface are worth knowing, because they cost real time:

- **A filesystem error must carry a numeric `code`.** PGlite's mount wrapper
  does `throw s.code ? new ErrnoError(s.code) : s`, and `ErrnoError` stores its
  argument in `.errno` untouched. A string name leaves `errno: "ENOENT"`, which
  Emscripten's syscall layer does not recognise, so an ordinary missing file —
  Postgres probing for a WAL segment that does not exist yet — escapes as a
  fatal error.
- **The root inode is the mount point.** `clear()` recreates `/` immediately; a
  filesystem with no root is one Postgres cannot open its data directory in.

### The memory ceiling is the design constraint

A blank cluster is ~40 MB of files and the wasm module asks for 64 MiB, against
128 MB per object. So the cluster is never materialised whole:

- the seed and every restore are read **one record at a time** straight into the
  filesystem (`restoreFromStream`), not unpacked as a tarball;
- a restore cannot happen beside a running engine, hence `restore: "restart"`;
- one PGlite instance per object, and therefore per isolate.

Measured: first boot 3.7 s on a deployed Worker, warm queries in the tens of
milliseconds, and a 40 MB cluster export in ~11 s (which is the gzip).

### What is not here

No extensions (PGlite's build has no arbitrary `CREATE EXTENSION`), no
`pg_dump`/`pg_restore` streaming, and no restore-in-place. The TCP wire protocol
is not implemented — durelate's own HTTP wire is the interface, the same as for
the other two engines.

## DuckDB: what the host had to add

DuckDB is the only engine that came from outside Relate's OPFS problem and
PGlite's memory problem, and it brought a different one: it writes to a *file*,
and a file here is a map of bytes in the object's SQLite.

- **Direct IO.** Through DuckDB's page buffer a checkpoint writes its data blocks
  and then loses the header block in a cached frame that
  `duckdb_web_flush_files` never writes back, so the file on disk still describes
  the database as it was opened. `useDirectIO` makes the map *be* the file.
- **One runtime per isolate, dispatched per module.** Emscripten's glue reads
  `globalThis.DUCKDB_RUNTIME` — a single slot. A runtime closed over one module's
  filesystem means the last module created in an isolate serves every earlier
  one's file calls, and two graphs then share one image. `installRuntime`
  therefore installs once and resolves the filesystem from the module the glue
  passes as its first argument, in a `WeakMap`.
- **Parameters are bound.** `query` runs a prepared statement whenever the caller
  supplied parameters, so a value cannot end a literal. Interpolating would make
  the host the injection surface.
- **`self.location`.** Emscripten computes a script directory with
  `self.location.href`; a deployed Worker has no `location`, and `wrangler dev`
  hides that with a build-time `define`. The binding defines a harmless one.
- **`ENVIRONMENT_IS_NODE`.** A Worker the bundler has given `nodejs_compat` makes
  `globalThis.process.versions.node` truthy, so the glue takes the Node path and
  reads `__dirname`. The build script pins the flag to `false`.

## The limit that applies to every engine

A statement budget is enforced inline, at the engine's cancellation points,
against a host clock. On Cloudflare **time is frozen for the duration of a
request**, so neither `Date.now()` nor `performance.now()` advances inside a
CPU-bound statement: a 1 ms budget on a million-row query cancels in 48 ms in
`workerd` under test and runs to completion on a deployed Worker. The real bound
there is the platform's CPU limit, which resets the isolate. Postgres has the
same problem from the other side: its own `statement_timeout` also needs a clock,
so a runaway SQL statement has no in-process bound either. See the README's
limits; the honest fix is an execution context the runtime can terminate.
