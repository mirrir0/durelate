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
- Graph names share the OPFS name grammar `[a-z0-9][a-z0-9_-]{1,62}`, because
  the graph name *is* the store name.

## 4. Why a freed slot keeps its bytes

The VFS frees a slot by dropping its catalog entry and pushing the id onto a
freelist. It does **not** truncate the slot. Consequences:

- `SUM(relate_files.len)` is not the store's size — it counts every slot ever
  allocated. `Graph#storeBytes()` counts only catalog-referenced slots.
- `exportImage` must filter to live slots, or every snapshot carries history.
- Space is reclaimed only when someone truncates the orphans —
  `reclaim()` in `src/catalog.ts`, run after a fold.

## 5. The engine patch

The bundle exposes `new`/`open`/`execute`/`executeScript`/`reset`. It does not
expose a checkpoint, and on `wasm32` there is no background checkpoint thread
(`spawn_interval_worker` returns `Ok(None)`) while the automatic trigger needs
64 MiB or 10 000 commits. A small graph would never fold.

`patches/0001-relate-wasm-checkpoint.patch` adds six lines to
`surfaces/relate-wasm/src/bindings.rs` exposing the engine's existing close
shape, `Database::checkpoint_if_pending()` (ADR-0646):

```rust
pub fn checkpoint(&self) -> Result<(), JsError> {
    self.db.checkpoint_if_pending().map_err(to_js_err)
}
```

It is idempotent — a session with nothing pending writes nothing — and a
read-only handle succeeds without writing. It is a candidate to upstream: the
CLI has a close shape and the WASM surface did not.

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
git apply ../patches/0001-relate-wasm-checkpoint.patch
bash scripts/build-wasm.sh --mode release
cd ..
pnpm wasm:sync                    # vendors + verifies
```

`pnpm wasm:sync` runs `scripts/verify-wasm.mjs` after copying. If the snippet's
surface changed, it fails and names what drifted. Then:

1. Read the diff in `js/opfs.js` and `src/opfs-shim.ts` together.
2. Add the missing method or fix the layout assumption.
3. Re-check `src/catalog.ts` against `opfs/catalog.rs`.
4. `node scripts/verify-wasm.mjs --update` to re-record `MANIFEST.json`, and
   **commit it in the same change** as the shim edit.

Bump `contractVersion` in the manifest whenever the *shape* changes, so a
reviewer can tell a routine re-vendor from a contract change.

## 8. What would make this unnecessary

An upstream "open on a caller-provided synchronous VFS" entry point — i.e. a
`RelateDb.openVfs(read, write, truncate, size, flush)` binding, or an
`opfs://` scheme that accepts a prepared handle table the way `prepareOpfs`
already returns one. The slot protocol is already backend-agnostic; only the
`prepare` step is OPFS-specific. That is the shape to propose upstream, and it
would delete `src/opfs-shim.ts` entirely.
