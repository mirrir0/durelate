# Durelate — exploration: an Alchemy-deployed Relate graph service on Cloudflare

**Status:** exploration, pre-implementation. Nothing here is a commitment.
**Date:** 2026-12-02
**Workspace:** `/Users/orchid/mirrir/durelate`

---

## 1. The question

We have two local checkouts:

- `duragres/` — Postgres 19 (PGlite/WASM) inside a Durable Object, reachable with `psql` over a raw TCP Worker trigger. Ships an `@duragres/alchemy` provider package.
- `relate/` — a Rust property-graph engine (Cypher) with CLI, Bolt, HTTP, MCP, and **WASM** surfaces.

Can we compose them into **durelate**: Relate's engine deployed to Cloudflare with Alchemy, using `duragres` as the structural template?

Short answer: **yes for a Worker-hosted, one-DO-per-graph service**, with one real engineering gap (durable storage for the engine) and three smaller ones (WASM loading under Workers' runtime-compilation ban, checkpointing without a timer, and query cancellation without a timeout).

---

## 2. duragres — how it is structured (the template)

### Layout

```
duragres/
  cloudflare.config.ts   Worker + DO + TCP trigger + bindings, in TypeScript
  src/
    index.ts             Worker entry: exports PgDO and the `connect` handler
    gateway.ts           TCP accept → per-connection session
    database/object.ts   PgDO (Durable Object): engine lifecycle, auth, limits
    database/lifecycle.ts metadata, name rules, TTL/claim
    engine/postgres.ts   PGlite (Postgres→WASM) boot, WAL hooks
    engine/page-fs.ts    BaseFilesystem over Durable Object SQLite
    engine/pool.ts       connection → shared backend multiplexing
    engine/wal.ts
    postgres/*           wire protocol (pg-gateway), messages, sockets
  alchemy/               publishable @duragres/alchemy provider package
  tls/                   separate Worker: Go crypto/tls → WASM (Workers have no server TLS)
  engine/                build pipeline that produces the precompiled .wasm artifacts
```

### The four ideas worth stealing

**1. Config as code, not `wrangler.toml`.** `cloudflare.config.ts` declares the worker, its DO export (`storage: "sqlite"`), a `triggers.connect({ protocol: "tcp", port: 8788 })` raw-TCP listener (Spectrum in prod), a `bindings.rateLimit` and a `bindings.json` config object. Note this is `@cloudflare/config`, *not* Alchemy — duragres predates the Alchemy v2 work and only ships an Alchemy **resource** package, not an Alchemy **stack**.

**2. The Durable Object is the database.** `PgDO extends DurableObject<Env>`; `start()` memoizes `Postgres.open(this.ctx.storage, name)`; connections are multiplexed onto one engine through `Pool`; SCRAM auth reads `pg_catalog.pg_authid` directly; TTL and "claim by setting a password" live in `lifecycle.ts`. One DO = one database = one Postgres backend, which is exactly the sharing model `pg-gateway` needs.

**3. `PageFs extends BaseFilesystem` — a synchronous filesystem over `storage.sql`.**

```ts
// src/engine/page-fs.ts
const PAGE = 8192;
sql.exec(`CREATE TABLE IF NOT EXISTS fs_nodes (id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, ...)`);
sql.exec(`CREATE TABLE IF NOT EXISTS fs_pages (node INTEGER NOT NULL, page INTEGER NOT NULL,
          data BLOB NOT NULL, PRIMARY KEY (node, page)) WITHOUT ROWID`);
```

Fixed 8 KiB pages in rows, `storage.transactionSync(...)` for atomicity. **DO SQLite is synchronous**, which is what makes a blocking `Vfs`/`BaseFilesystem` implementable at all.

**4. Precompiled WASM, no runtime compilation.**

```ts
// src/engine/postgres.ts
import pgliteWasmModule from "../../engine/runtime/pglite.wasm";
import callback1 from "../../engine/runtime/callback-1.wasm";
// "Workers forbids runtime Wasm compilation, so swap Emscripten's dynamic
//  callback adapters and dlopen()ed extensions for precompiled modules."
```

They import the `.wasm` files as modules at build time and replace Emscripten's `addFunction` with precompiled adapter instances. **This is the single most important constraint for durelate** and it is already solved in the sibling project.

### The Alchemy integration pattern

`alchemy/src/Database.ts` is a `Resource<"Duragres.Database", Props, Attributes, never, Providers>` with `effect as providerEffect` from `alchemy/Provider`, a `Diff`-aware reconcile, physical-name generation, and `Redacted` secrets. `Providers.ts` builds a `ProviderCollection` from a `Layer` that provides `DatabaseProvider()` plus a `ServerConfig` layer. `Connect.ts` is the Worker-side binding. `client.ts` is a dependency-light Postgres client with no Alchemy/Effect imports.

**Takeaway:** the duragres pattern for "a non-Cloudflare-native service exposed as Alchemy resources" is *resource package + provider layer + binding*, and it is clean. But duragres does **not** show the Alchemy-stack side (`alchemy.run.ts` provisioning Workers/DOs) — we get that from the Alchemy tutorial instead.

---

## 3. relate — how it is structured

### Workspace

Rust workspace, version `1.5.1`, ~40 crates:

- `relate/relate-*` — the engine: `parser` → `planner` → `executor`, with `relate-storage` (WAL + snapshot codecs), `relate-ontology`, `relate-markdown`.
- `surfaces/relate-*` — one crate per way in: `cli`, `bolt`, `http`, `mcp`, `serve`, `wasm`, `ffi`, `python`, `arrow`, `import`, `load`, `auth`.
- `clients/` — dotnet, go, java, javascript, swift over the typed C ABI.
- `extensions/` — wire, fs-to-graph, git-to-graph, dungeon, ideas.

### The surface that matters: WASM

`surfaces/relate-wasm` publishes `@relate/relate-wasm`. Built by `make build-wasm` → `cargo build --profile release-wasm --target wasm32-unknown-unknown` + `wasm-bindgen --target web` + `wasm-opt -Oz`.

Exported JS surface:

```ts
new RelateDb(readOnly?, preview?)          // in-memory
RelateDb.open("opfs://<name>", ...)        // durable browser store (dedicated worker only)
db.execute(query, paramsJson)  -> string   // ONE statement, wire envelope as JSON
db.executeScript(script, paramsJson) -> string[]  // many statements, stops at first error
db.reset()
```

The envelope is `{ columns, columnTypes, rows, stats, plan, notifications, elapsed_ms, error }` — **exactly the shape an HTTP handler wants to return**. This is the whole HTTP surface we need, already in TypeScript-callable form.

Documented wasm constraints (`docs/api/wasm/spec.md`):

- **`:memory:` by default**; filesystem paths rejected; `opfs://` is the only durable store.
- **JSON snapshot codec only** — no Parquet on wasm32.
- **Single-threaded** — no background checkpoint timer.
- **No statement timeout** — "a host that must bound a statement runs the engine in a Web Worker and terminates the worker."

### Storage: a synchronous, pluggable `Vfs`

```rust
pub trait Vfs: Send + Sync {
    fn durable(&self) -> bool;
    fn create_dir_all(&self, path: &str) -> Result<()>;
    fn list_dir(&self, path: &str) -> Result<Vec<String>>;
    fn exists(&self, path: &str) -> Result<bool>;
    fn metadata(&self, path: &str) -> Result<VfsMeta>;
    fn open(&self, path: &str, opts: VfsOpen) -> Result<Box<dyn VfsFile>>;
    fn remove_file(&self, path: &str) -> Result<()>;
    fn remove_dir_all(&self, path: &str) -> Result<()>;
    fn rename(&self, from: &str, to: &str) -> Result<()>;
    fn sync_dir(&self, path: &str) -> Result<()>;
}
pub trait VfsFile: Send { write_all, read_exact, seek, sync_all, durability_barrier, set_len, len }
```

Backends: `NativeVfs` (host, unix only), `BundleVfs` (single `.rl` file), `MemoryVfs` (non-durable, used by `new RelateDb()`), `OpfsVfs` (browser).

**The OPFS backend is the blueprint for a Durable Object backend.** It is a *catalog + 64 fixed slots*, where every slot is a sync access handle, and the Rust side never does async I/O:

```js
// surfaces/relate-wasm/js/opfs.js
export const OPFS_SLOT_COUNT = 64;
// prepareOpfs(name) -> { catalog: <handleId>, slots: [<handleId> x64] }
// then: slotRead / slotWrite / slotTruncate / slotSize / slotFlush — all synchronous
```

JS allocates the handles once (async), Rust calls sync functions forever after. `OpfsVfs::open_slots` reads the catalog to learn the slot→path mapping and freelist. Swap "sync access handle" for "rows in DO SQLite" and the design transfers unchanged.

### Surfaces that will *not* transfer

- `relate-http` — raw `httparse` + thread-per-connection + `flate2`. Native only.
- `relate-serve` — `signal-hook`, accept loop, thread-per-connection. Native only.
- `relate-bolt` — a TCP protocol. Would need a raw TCP trigger (duragres-style) or a container.
- `relate-mcp` — worth checking; if it is transport-agnostic and can sit on `fetch`, it is the cheapest way to give agents a graph.

### Scope limits that shape the product (`docs/limitations.md`)

- **One graph per store**, one process, **single user or agent per process**. Not a multi-tenant server.
- Working set fits in memory. Not a warehouse.
- Fixed namespaces (`neo4j`, `system`, `system_ontologies`); no multi-database switching.

For durelate this maps cleanly: **one Durable Object per graph**, and the "single user per process" limit becomes a per-DO auth decision we have to invent.

---

## 4. Gap analysis

| # | Gap | Severity | Notes |
|---|-----|----------|-------|
| 1 | No durable VFS for Workers | **High** | `MemoryVfs` loses everything on eviction. Need `DurableObjectVfs`. |
| 2 | WASM loading under the runtime-compilation ban | Medium | Use a statically imported `.wasm` module + `initSync({ module })` instead of `init(url)`. Verify the `--target web` glue supports it; duragres proves the pattern. |
| 3 | No background checkpoint timer on wasm | Medium | Checkpoint explicitly: on write-batch end, on DO alarm, on idle. |
| 4 | No statement timeout | Medium | DO is single-threaded; a runaway Cypher blocks the object. Options: DO alarm + `ctx.abort`, or run the engine in a Worker Loader sandbox and terminate it. |
| 5 | `OpfsVfs` is `pub(crate)` and OPFS-specific | Medium | Either fork/add a `SlotVfs` seam upstream, or add a new `DoVfs` in a fork. Upstreaming a generic "external slot provider" is the cleaner path. |
| 6 | Slot-as-blob vs DO row size | Low | A slot is a growable blob. Chunk it the way duragres pages at 8 KiB instead of one giant value. |
| 7 | No auth model | Medium | relate is single-user. durelate needs per-graph tokens if it is exposed on the public internet. |
| 8 | No Alchemy stack for Workers/DOs | Low | Tutorial parts 1–2 cover it; duragres only has the resource-package half. |
| 9 | `wasm32-unknown-unknown` not installed locally; no `wasm-pack` | Low | `rustup target add wasm32-unknown-unknown`; the repo's `scripts/build-wasm.sh` drives the rest. |

---

## 5. Proposed shape

### Runtime

```
        ┌──────────────────────── Worker (fetch) ────────────────────────┐
        │  POST /query, /script   → route by graph name                  │
        │  (later) /mcp                                                 │
        └───────────────────────────┬───────────────────────────────────┘
                                    │ binding: GRAPHS.getByName(name)
                    ┌───────────────▼────────────────┐
                    │  GraphDO  (one per graph)      │
                    │  storage: sqlite               │
                    │  ┌──────────────────────────┐  │
                    │  │ relate_bg.wasm (module)  │  │
                    │  │   RelateDb over DoVfs    │  │
                    │  └──────────────────────────┘  │
                    │  catalog + N page slots        │
                    │  alarm → checkpoint / evict    │
                    └───────────────┬────────────────┘
                                    │ snapshot (JSON codec)
                            ┌───────▼────────┐
                            │  R2 Bucket     │  export / import / backup
                            └────────────────┘
```

- **One DO per graph.** Matches relate's one-graph-per-store model and gives per-graph isolation and locality.
- **R2 for snapshots**, not for the live store: the live store is DO SQLite, R2 holds `.rl` bundles for export/import/backup and for cloning a graph into a new DO.
- **HTTP first**, MCP second. `execute`/`executeScript` already return the wire envelope; the handler is mostly routing + error mapping.

### Alchemy stack (sketch — current state of `alchemy.run.ts`)

Today, per the getting-started guide, `alchemy.run.ts` declares **only** the bucket:

```ts
export default Alchemy.Stack("Durelate", {
  providers: Cloudflare.providers(),
  state: Cloudflare.state(),
}, Effect.gen(function* () {
  const bucket = yield* Cloudflare.R2.Bucket("Bucket");
  return { bucketName: bucket.bucketName };
}));
```

The target stack adds the Worker and the DO (shape from the Alchemy Durable Objects guide — verify against the real API at build time):

```ts
const graph = yield* Cloudflare.DurableObject("Graph", ...);   // storage: "sqlite"
const api   = yield* Cloudflare.Worker("Api", {
  main: "./src/worker.ts",
  bindings: { GRAPHS: graph, SNAPSHOTS: bucket },
});
return { url: api.url, bucketName: bucket.bucketName };
```

### The `@durelate/alchemy` package (later, optional)

Mirror `@duragres/alchemy`: a `Durelate.Graph` resource whose create/destroy drives the DO's lifecycle, plus a `Durelate.Connect` binding for Workers. Worth doing only once the runtime shape is stable — the resource package is the *last* layer, not the first.

---

## 6. Decisions needed

1. **Fork or upstream?** Does the DO VFS live in a fork of `relate`, or do we propose a generic "external slot provider" seam upstream (which `OpfsVfs` would then also use)?
2. **Who is the user?** An agent over MCP, an app over HTTP, or a human in a browser (which would want the WASM package directly and OPFS, no server at all)?
3. **Auth.** Per-graph bearer token minted by Alchemy and bound into the Worker? Nothing? Cloudflare Access in front?
4. **Multi-tenancy.** "One DO per graph, anyone who knows the name can query" is fine for a demo and wrong for production. Duragres solved this with "claim by setting a password" — do we want the analogue?
5. **Bolt/TCP.** Do we need driver compatibility (Neo4j Browser), which forces a raw TCP trigger or a container? Or is HTTP enough for the MVP?
6. **Timeout policy.** DO alarm + abort, or Worker Loader sandbox?
7. **Checkpoint policy.** Every write? Every N writes? On alarm only? This is the durability/latency dial.

---

## 7. Phased plan

| Phase | Deliverable | Proves |
|-------|-------------|--------|
| **P0** | R2 Bucket provisioned via Alchemy (done in code, deploy pending sign-in) | Alchemy stack works |
| **P1** | Worker + `RelateDb` in-memory, `POST /query` | The WASM engine runs in a Worker at all |
| **P2** | `GraphDO` + DO-SQLite VFS, one graph per DO | Durability across eviction |
| **P3** | Checkpoint + R2 export/import | Backup, clone, and a reason for the bucket |
| **P4** | Auth + limits (timeout, size, per-graph tokens) | Something safe to expose |
| **P5** | Tests (tutorial part 3), `alchemy dev` (part 4), CI previews (part 5) | It is a real project |
| **P6** | `@durelate/alchemy` provider package | Composable with other Alchemy stacks |

**P1 is the go/no-go gate.** If `relate_bg.wasm` will not load in workerd, everything after it changes shape (Worker Loader, or a container, or a different surface). Do P1 before designing P2.

---

## 8. Status log

- **2026-12-02** — Explored both checkouts. Alchemy scaffolded in `/Users/orchid/mirrir/durelate`: `alchemy@2.0.0-beta.87`, `@alchemy.run/cloudflare@2.0.0-beta.87`, `effect@4.1.7`, `@effect/platform-bun`, `@effect/platform-node` installed with pnpm; `workerd` build script allowed via `pnpm-workspace.yaml`. `alchemy.run.ts` declares Stack `Durelate` with one R2 `Bucket`, no Worker. Deploy blocked on Cloudflare profile sign-in (`pnpm alchemy profile edit --add Cloudflare`, interactive OAuth).

+++ Agent notes

### Facts verified by reading the checkouts

- `duragres/src/engine/page-fs.ts` — `PageFs extends BaseFilesystem`, tables `fs_nodes` / `fs_pages` / `fs_meta`, `PAGE = 8192`, `storage.transactionSync`.
- `duragres/src/engine/postgres.ts` — comment "Workers forbids runtime Wasm compilation, so swap Emscripten's dynamic callback adapters and dlopen()ed extensions for precompiled modules"; `.wasm` files imported as modules.
- `duragres/cloudflare.config.ts` — `exports.durableObject({ storage: "sqlite" })`, `triggers.connect({ protocol: "tcp", port: 8788, address: "localhost" })`, `bindings.rateLimit`, `bindings.json`, `compatibilityDate: "2026-11-19"`.
- `relate/relate-storage/src/vfs/mod.rs:258` — the `Vfs` trait; `MemoryVfs` in `vfs/memory.rs` is `durable() == false`.
- `relate/surfaces/relate-wasm/src/opfs/vfs.rs` + `js/opfs.js` — catalog + `OPFS_SLOT_COUNT = 64` sync access handles.
- `relate/surfaces/relate-wasm/src/bindings.rs` — `RelateDb::{new, open, execute, execute_script, reset}`.
- `relate/docs/api/wasm/spec.md` — JSON codec only, single-threaded, no checkpoint timer, no statement timeout.
- `relate/relate-http/Cargo.toml` — `httparse`, `flate2`; `relate-serve` uses `signal-hook`. Native-only.
- `relate/Makefile:45` — `build-wasm: bash scripts/build-wasm.sh --mode release`.
- `relate/Cargo.toml` — `relate-storage` is `default-features = false` in the workspace dependency, so Parquet is opt-in per consumer.

### Not yet verified (do these before P2)

- Does `wasm-bindgen --target web` output expose `initSync({ module })` in the pinned version, and will workerd accept a statically imported `.wasm` module passed to it?
- Real `relate_bg.wasm` size after `wasm-opt -Oz` — cold-start budget for a Worker.
- Whether `relate-mcp` can be driven from a `fetch` handler without the native accept loop.
- `Cloudflare.DurableObject` and `Cloudflare.Worker` exact signatures in `@alchemy.run/cloudflare@2.0.0-beta.87`.

+++
