# The OPFS shim contract

durelate persists Relate to Durable Object SQLite by implementing **the browser
OPFS API** underneath the upstream `@relate/relate-wasm` bundle. That is the
whole trick, and it is also the whole risk: the shim is an adapter whose far
side we do not own. This document is the contract, so the coupling is visible
instead of implied.

Enforced by `node scripts/verify-wasm.mjs` (run by `pnpm wasm:sync` and
`pnpm typecheck`'s sibling `pnpm wasm:verify`).

---

## 1. Why a browser API at all

Relate's WASM bundle has exactly one durable-store entry point:

```js
const db = await RelateDb.open("opfs://<name>", readOnly?, preview?);
```

There is no "open on my storage" seam. The bundle's `js/opfs.js` snippet is the
only place the engine reaches for a filesystem, and it reaches for the browser's
Origin Private File System. Inside a Durable Object, `ctx.storage.sql.exec` is
**synchronous**, which is what makes it possible to satisfy that API with
SQLite: `createSyncAccessHandle()` returns an object whose `read`/`write`/etc.
are blocking, and a SQL statement is blocking.

So the shim supplies the browser surface, the bundle keeps using its own
catalog/slot-pool/`Vfs` logic, and no part of the engine is forked.

## 2. The surface the shim implements

`js/opfs.js` calls exactly this, and `scripts/verify-wasm.mjs` fails if it ever
calls more:

| Call | Shim provides |
|---|---|
| `navigator.storage.getDirectory()` | a root directory handle |
| `dir.getDirectoryHandle(name, {create})` | a path-prefixed directory handle |
| `dir.getFileHandle(name, {create})` | a file handle |
| `file.createSyncAccessHandle()` | a handle over one `relate_files` row |
| `handle.getSize()` | the row's recorded `len` |
| `handle.read(view, {at})` | copies from `relate_chunks` into wasm memory |
| `handle.write(view, {at})` | read-modify-writes the affected 8 KiB chunks |
| `handle.truncate(n)` | drops chunks past `ceil(n / CHUNK_SIZE)` |
| `handle.flush()` | no-op — every write is already its own committed statement |
| `handle.close()` | marks the handle closed |

One non-obvious requirement: `opfs.js` refuses to run unless it believes it is
in a dedicated worker (`self instanceof DedicatedWorkerGlobalScope`). The shim
supplies a class with a `Symbol.hasInstance` predicate rather than touching the
global object's prototype — `instanceof` consults the right-hand side, so a
predicate is sufficient and far safer inside workerd.

## 3. Layout invariants the rest of the code depends on

`src/catalog.ts` reads the pool's catalog to decide which slots are live, and
`src/image.ts` uses that to export only live slots. Both rely on these facts:

- Files are created as `relate/<graph>/catalog`, then
  `relate/<graph>/slot-00` … `slot-63` (2-digit, zero-padded).
- The catalog file is `MDBOPF01` | `u32 version` | `u32 count` |
  `count × (u32 slot, u32 pathLen, path bytes)` | `u32 crc32`.
  Source of truth: `relate/surfaces/relate-wasm/src/opfs/catalog.rs`.
- **A catalog slot number is an index into the pool (`0..63` → `slot-00..63`),
  not a `relate_files.id`.** Resolving it through the physical path is the only
  correct mapping. Getting this wrong is not a subtle bug — see §6.
- A graph's **id** (`g_<ULID>`) is the store name, not its human name: ids are
  immutable, names are a D1 column and can change. The id shares the OPFS name
  grammar `[A-Za-z0-9_-]` (see `src/ids.ts`).

## 4. Why a freed slot keeps its bytes

The VFS frees a slot by dropping its catalog entry and pushing the id onto a
freelist. It does **not** truncate the slot. Consequences:

- `SUM(relate_files.len)` is not the store's size — it counts every slot ever
  allocated. `Graph#storeBytes()` counts only catalog-referenced slots.
- `exportImage` must filter to live slots, or every snapshot carries history.
- Space is reclaimed only when someone truncates the orphans —
  `reclaim()` in `src/catalog.ts`, run after a fold.

## 5. The engine patches

The bundle exposes `new`/`open`/`execute`/`executeScript`/`reset`. Four things a
host needs are missing, and each is a small, self-contained patch:

**0001 — `checkpoint()`.** On `wasm32` there is no background checkpoint thread
(`spawn_interval_worker` returns `Ok(None)`) while the automatic trigger needs
64 MiB or 10 000 commits, so a small graph would never fold. Six lines expose
the engine's existing close shape, `Database::checkpoint_if_pending()`
(ADR-0646). Idempotent; a read-only handle succeeds without writing.

**0002 — the statement deadline on wasm.** `relate_core::deadline` arms a shared
timer thread, which does not exist on wasm — `arm()` is a deliberate no-op
there, so `Connection::set_statement_timeout` never fires. The patch installs a
host clock (`relate::install_wasm_clock`, fed `performance.now()` by the wasm
surface) and stores the deadline on the `CancelToken`, where `is_cancelled()`
checks it at the cancellation points the executor already samples. The surface
gains `set_statement_timeout(ms)`. Native behaviour is untouched.

The clock choice is deliberate and still not enough: a Cloudflare Worker freezes
time for the duration of a request, so **neither** `Date.now()` nor
`performance.now()` advances inside a CPU-bound statement — the budget fires in
`workerd` under test and in any host whose clock moves, and is inert on a
deployed Worker. See the README's limits; the honest fix is an execution
context the runtime can terminate.

**0003 — the classified error envelope.** `relate_error::error_info` already
single-sources the Neo4j code, the GQLSTATUS, the stage and the retryable bit
(ADR-0502), and `client_message()` decides what a trust boundary may show. The
wasm envelope carried only the message, so every consumer re-derived the code by
substring. The patch adds `errorCode`, `errorGqlStatus`, `errorStage`,
`errorRetryable`, and builds the message from `client_message` — internal-stage
failures no longer leak a host path.

**0004 — managed transactions.** `Connection::begin/commit/rollback` exist, and
the native HTTP surface implements Query API v2's transaction registry on top of
them. The wasm handle held exactly one connection and exposed no verbs. The
patch keeps a map of transaction id → connection, and adds `tx_begin`,
`tx_execute`, `txExecuteScript`, `tx_commit`, `tx_rollback`, `txOpen`,
`txCloseAll`, `txSetStatementTimeout`, plus `set_access_mode` for the
auto-commit connection. The *policy* (ids, idle sweep, cap, budgets) stays in
`src/graph-do.ts`, where a Durable Object can own it without a lock.

All four are candidates to upstream: each exposes something the engine already
has and the wasm surface simply did not.

## 6. Failure modes already paid for

- **Slot numbers mistaken for row ids.** The first `reclaim` treated catalog
  slot `61` as `relate_files.id` 61. It matched nothing, so every slot looked
  dead, so it truncated the live WAL. The graph died with
  `truncated WAL magic: wal/00000002.log` and was restored from a snapshot.
  `reclaim` is now fail-closed: it refuses unless every catalog entry resolves
  to a file *and* the store names both `graph.json` and a `wal/` file.
- **A fold that appeared to grow the store.** It had worked: the WAL went
  270 KB → 8 bytes while the freed slot kept 270 KB. The metric and the export
  were wrong, not the engine.

## 7. Upgrading the bundle

```sh
cd relate
git checkout <new-tag>            # or git pull
for patch in ../patches/0*.patch; do git apply "$patch"; done
bash scripts/build-wasm.sh --mode release
cd ..
pnpm wasm:sync                    # vendors + verifies
```

`verify-wasm.mjs` checks all four patches twice over: that the source fact each
one introduces is present in the checkout, and that the vendored bundle carries
its surface (a declaration in `relate.d.ts`, or — for the error envelope — the
field names in the wasm binary). A patch that is written down but not in the
bundle is a runtime failure waiting for its first caller.

`pnpm wasm:sync` runs `scripts/verify-wasm.mjs` after copying. If the snippet's
surface changed, it fails and names what drifted. Then:

1. Read the diff in `js/opfs.js` and `src/opfs-shim.ts` together.
2. Add the missing method or fix the layout assumption.
3. Re-check `src/catalog.ts` against `opfs/catalog.rs`.
4. `node scripts/verify-wasm.mjs --update` to re-record `MANIFEST.json`, and
   **commit it in the same change** as the shim edit.

Bump `contractVersion` in the manifest whenever the *shape* changes, so a
reviewer can tell a routine re-vendor from a contract change. It is at **2**
since the four-patch surface landed.

## 8. What would make this unnecessary

An upstream "open on a caller-provided synchronous VFS" entry point — i.e. a
`RelateDb.openVfs(read, write, truncate, size, flush)` binding, or an
`opfs://` scheme that accepts a prepared handle table the way `prepareOpfs`
already returns one. The slot protocol is already backend-agnostic; only the
`prepare` step is OPFS-specific. That is the shape to propose upstream, and it
would delete `src/opfs-shim.ts` entirely.
