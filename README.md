# durelate

Arbitrary numbers of durable [Relate](https://relatedb.ai) graphs on Cloudflare —
Cypher in, Cypher out, one Durable Object per graph, snapshots archived in D1.

```sh
curl -s -X POST https://durelate-api-live-orchid-qgbek2zeuce7fdqc.mirri.workers.dev/graphs
# { "name": "g-da5f159fe2fc", "token": "0ed1d8…", "url": "…" }

curl -s -X POST …/graphs/g-da5f159fe2fc/query \
  -H "authorization: Bearer 0ed1d8…" -H 'content-type: application/json' \
  -d '{"cypher":"RETURN 1 + 2 AS sum"}'
```

## Shape

```
Worker (control plane)            Durable Object (one per graph)
  POST /graphs        mint          Graph
  POST /graphs/:n/query  ─────────►  relate_bg.wasm (upstream, unmodified)
  POST /graphs/:n/export            over a SQLite VFS in ctx.storage
  POST /graphs/:n/import
        │
        ├─► D1   graph index + snapshot chunks   (source of truth)
        └─► R2   snapshot mirror                 (bulk bytes)
```

## Why it is built this way

**A Durable Object per graph.** Relate is one graph per store, single-threaded,
single user, and its storage layer is a *synchronous* `Vfs`. A Durable Object is
the only Cloudflare primitive with all three: one execution context, synchronous
SQLite, state that outlives the isolate. "Arbitrary numbers" is free — you name
an object, you have a graph.

**The engine is upstream, plus six lines.** The WASM bundle opens its durable
store with `RelateDb.open("opfs://<name>")`, which only touches four browser
calls and six synchronous methods. `src/opfs-shim.ts` implements exactly those
over `ctx.storage.sql`, so the stock bundle persists to Durable Object storage
unchanged — catalog, slot pool, freelist and VFS semantics all stay
upstream-owned. The one exception is `patches/0001-relate-wasm-checkpoint.patch`,
which exposes the engine's existing `checkpoint_if_pending()` so a graph can
fold its WAL.

That shim is an adapter whose far side we do not own, so the coupling is
written down and enforced: **[docs/OPFS-SHIM.md](docs/OPFS-SHIM.md)** is the
contract, and `pnpm wasm:verify` fails the build when a rebuilt bundle drifts
from it (changed exports, a new handle method, a renamed slot file) or when the
engine patch is missing. `pnpm wasm:sync` records a manifest of the vendored
bytes plus the upstream commit, so a re-vendor is always a reviewed change.

Two details make that work:

- `opfs.js` refuses to run outside a dedicated worker. `instanceof` consults
  `Symbol.hasInstance` on the right-hand side, so a predicate class satisfies the
  guard without surgery on the global object.
- The shim installs a module-global (`navigator.storage`), and Durable Objects of
  one class share an isolate. Opens are serialised so the global points at the
  right storage for the duration of its own `prepareOpfs`; after `open` resolves
  the engine holds its handles directly and never reads it again.

**Snapshots are the storage, not a copy of it.** The store *is* two SQLite
tables, so an image is those rows serialized (`src/image.ts`). Export is a read,
import is a write, and the round trip is byte-exact because it is the same
representation the engine already reads. D1 holds the chunks; R2 holds a mirror,
so an evicted D1 database still leaves the archive recoverable.

**Claims are per graph, from birth.** `POST /graphs` mints a 32-byte token,
stores only its SHA-256 in the object, and returns it once. The object verifies
every request itself — so authorization survives losing the D1 index entirely.

## API

### Neo4j Query API v2

The graph name *is* the database name, so `/db/<graph>/query/v2` runs Cypher
against that graph with any HTTP client:

```sh
# discovery document (public — what tooling probes before it has credentials)
curl -s $BASE/

# one auto-commit statement; password is the graph token
curl -s -u "neo4j:$TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"MATCH (p:Person) RETURN p.name AS name"}' \
  "$BASE/db/$NAME/query/v2"
# {"data":{"fields":["name"],"values":[["Ada"]]}}

# Bearer works too, and parameters bind
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"RETURN $n AS n","parameters":{"n":42}}' \
  "$BASE/db/$NAME/query/v2"
```

- `GET /` — discovery (`query`, `transaction`, `neo4j_version`, `neo4j_edition`,
  `auth_config`). Public, and answered before the D1 gate so it survives an
  unavailable registry.
- `POST /db/:graph/query/v2` — auto-commit statement. Accepts
  `application/json` and the `application/vnd.neo4j.query*` family; anything
  else is `415`.
- Errors are `{"errors":[{"code","message"}]}`; the engine's message passes
  through verbatim and only the code is classified.
- `/tx` routes answer a typed error — see the limits below.

`neo4j-driver` will **not** connect: it speaks Bolt only (`neo4j://`,
`bolt://`, and the TLS variants) and has no HTTP transport. This endpoint is for
HTTP clients, `relate pull`/`push`, and anything that speaks Query API v2.

### durelate routes

| Route | Purpose |
|---|---|
| `POST /graphs` | Mint a graph. `{name?}` → `{name, token}`; the token is shown once. |
| `GET /graphs` | Index of every graph. Requires `ADMIN_TOKEN`; disabled when unset. |
| `GET /graphs/:name` | Size and readiness. |
| `DELETE /graphs/:name` | Wipe the object and deregister it. |
| `POST /graphs/:name/query` | One statement. `{cypher, params?}` → wire envelope. |
| `POST /graphs/:name/script` | Many statements → array of envelopes. |
| `POST /graphs/:name/export` | Snapshot to D1 + R2 → snapshot record. |
| `POST /graphs/:name/import` | `{snapshotId}` → restore into the object. |
| `GET /graphs/:name/snapshots` | Snapshot history for one graph. |
| `GET /snapshots/:id` | Download an image (`x-durelate-sha256` header). |
| `GET /service` | The route map (the old `GET /` banner). |

## A social graph, end to end

`scripts/social-graph.mjs` mints a graph, seeds 36 people / 165 follows / 102
posts / 287 likes through Query API v2, then runs the queries you would actually
want:

```sh
pnpm social-graph                     # mints a graph named 'social', prints the token once
pnpm social-graph --token <token>     # re-run the queries against it
```

Seeding is five statements, not five hundred requests — each `UNWIND`s a
parameter array and writes the whole collection at once. That is what parameters
are for: the graph is data, not DDL.

Measured on the live deployment:

| | |
|---|---|
| Most followed | `edsger-dijkstra` 17, `barbara-liskov` 16, `grace-hopper` 13 |
| Mutual follows | 19 pairs |
| Farthest reachable from `ada-lovelace` | 3 hops (`ada → grace → zara → brendan`) |
| Unreachable within 6 hops | 0 of 35 |
| City density | Bogotá 23 internal follows, Nairobi 22, Montreal 2 |
| Snapshot | 142 KB image, archived to D1 + R2 |

## Folding the WAL

`POST /graphs/:name/checkpoint` folds the write-ahead log into the snapshot:

```sh
curl -s -X POST "$BASE/graphs/social/checkpoint" -H "authorization: Bearer $TOKEN"
# {"name":"social","before":270745,"after":76447,"folded":194298}
```

Three things had to line up, and only the first is obvious:

1. **The engine needed a way to be asked.** `checkpoint_if_pending` (the close
   shape the CLI uses, ADR-0646) is public on `Database` but the WASM surface
   never exposed it. Six lines in `bindings.rs`.
2. **A freed slot keeps its bytes.** The OPFS VFS frees a slot by dropping its
   catalog entry and pushing the id onto the freelist — it never truncates the
   slot. So after a fold the WAL goes 270 KB → 8 bytes while the store's
   *allocated* size goes **up**. `src/catalog.ts` reads the catalog, and
   `reclaim` truncates the slots it no longer names.
3. **The catalog's slot numbers are not row ids.** They index the OPFS pool
   (`0..63` → `slot-00..63`), so they must be resolved through the physical
   path. Assuming the two integers were the same number silently matched
   nothing, and an early `reclaim` truncated every live slot — including the
   WAL — and destroyed a graph. It was restored from the snapshot archive, and
   `reclaim` now refuses unless every catalog entry resolves and the store
   names both `graph.json` and a `wal/` file.

Exports use the same live-slot set, so an image is the graph, not the graph
plus its history: the social graph exports as 5 files / 76 KB instead of 65
files / 350 KB, and restores byte-exact.

## Build

```sh
pnpm wasm:sync      # vendor the bundle, re-record MANIFEST.json, verify the contract
pnpm typecheck      # tsc + the shim contract gate
pnpm deploy         # provision + upload
```

`relate/` is not part of this repo. Clone it at the commit pinned in
`src/relate-wasm/MANIFEST.json`, apply the patch, and build:

```sh
git clone git@github.com:relatedb/relate.git
cd relate && git checkout 78e218e2   # see MANIFEST.json → relateCommit
git apply ../patches/0001-relate-wasm-checkpoint.patch
bash scripts/build-wasm.sh --mode release
cd .. && pnpm wasm:sync
```

The vendored bundle is the **dev** build (13 MB). For production, rebuild it in
release mode (~4.3 MB) and re-sync:

```sh
cd relate && bash scripts/build-wasm.sh --mode release && cd ..
pnpm wasm:sync
```

Upgrading Relate itself — re-applying the patch, reading a contract failure,
and what to do about it — is [docs/OPFS-SHIM.md §7](docs/OPFS-SHIM.md).

## Known limits

- **No statement timeout.** The wasm build has no timer thread and a Durable
  Object is single-threaded, so a runaway Cypher blocks its own object until the
  isolate is killed. The fix is a per-query sandbox (Worker Loader), not a
  bigger timeout.
- **Checkpointing is host-driven.** Relate's automatic checkpoint fires at 64 MiB
  or 10 000 commits, and the background timer that also folds on an interval
  does not exist on wasm (`spawn_interval_worker` returns `Ok(None)`). `db.checkpoint`
  is a declared-but-`.executable(false)` procedure, so it cannot be called from
  Cypher either. The WASM surface therefore exposes `checkpoint()` (a 6-line
  addition to `surfaces/relate-wasm/src/bindings.rs`), and the object folds when
  the store grows past `CHECKPOINT_GROWTH_BYTES`, before every export, and on
  `POST /graphs/:name/checkpoint`.
- **Import is not concurrent with use.** Restoring drops the open engine first;
  queries during a restore are refused.
- **No explicit transactions.** Query API v2's `/tx` routes are refused rather
  than faked: the WASM bundle exposes `execute`/`executeScript` and no
  begin/commit, so there is no transaction to pin across requests.
- **v2 error codes are inferred.** The WASM envelope carries an error message
  and no SQLSTATE, so `codeFor` classifies on the message text.
- **The D1 index is best-effort.** It can drift from reality (a failed create
  leaves an inert object). Authorization never depends on it.
- **State is local.** `Alchemy.localState()` — a prototype convenience. CI needs
  a remote state store.
