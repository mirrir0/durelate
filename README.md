# durelate: Relate Serverlessly

Arbitrary numbers of durable graphs on Cloudflare — one Durable Object per graph,
snapshots archived in D1 and mirrored in R2. A graph is created with one of three
engines and speaks that engine's language: **Relate** (Cypher),
**PGlite** (PostgreSQL 18 in the object) or **SQLite** (the object's own storage).

```sh
# the Worker's URL: `alchemy deploy` prints it, and it is in the stack output
BASE=https://durelate-api-live-orchid-23bdkmfyy6dkvs4s.mirri.workers.dev

# operator: a tenant, whose key is the credential that mints graphs
curl -s -X POST $BASE/tenants -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"name":"acme"}'
# { "id": "t_…", "name": "acme", "key": "tk_…" }

# tenant: a graph. The token is shown once.
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"social"}'
# { "id": "g_01M8…", "name": "social", "token": "ok_…" }

# owner: a statement, over Neo4j Query API v2
curl -s -u "neo4j:ok_…" -H 'content-type: application/json' \
  -d '{"statement":"RETURN 1 + 2 AS sum"}' \
  "$BASE/db/g_01M8…/query/v2"
# {"data":{"fields":["sum"],"values":[[3]]}}
```

## Shape

```
durelate-api  (control plane)          one Worker per engine family
  POST /tenants       mint                 durelate-relate   Graph DO + relate wasm
  POST /graphs        mint   ──────────►   durelate-pglite   Graph DO + PostgreSQL
  POST /db/:id/query/v2                    durelate-sqlite   Graph DO + object SQLite
  POST /graphs/:id/schema
  POST /graphs/:id/export                each hosts `Graph`; the control plane
  POST /graphs/:id/import                binds that class across scripts and
  POST /graphs/:id/wipe                  routes by the graph's engine
        │
        ├─► D1   tenants, graph index, snapshots, control events
        └─► R2   snapshot mirror (bulk bytes)
```

One Worker per engine is not tidiness: Relate's wasm, PGlite's 40 MB cluster
image and DuckDB's 41 MB module cannot share a script without one engine paying
for another's cold start — and DuckDB would not fit at all. The engine is chosen
when a graph is created and decides which Worker hosts its object.

The host is engine-agnostic: identity, credentials, caps, audit, snapshots and
the wire are the same for every engine. An engine owns a dialect and the bytes it
stores them in, and there are three:

| engine | dialect | what it is |
|---|---|---|
| `relate` | `cypher` | Relate's wasm build, vendored and patched |
| `pglite` | `postgres` | **PostgreSQL 18 compiled to wasm**, its filesystem in the object |
| `sqlite` | `sqlite` | the object's own storage, exposed as a SQL source |

[The three engines](#the-three-engines) covers how each is created, what it does
on first open and what it stores. `docs/ENGINES.md` is the contract and the
capability matrix behind it. The engine is chosen when the graph is created and
never changes.

## Why it is built this way

**A Durable Object per graph.** Relate is one graph per store, single-threaded,
single user, and its storage layer is a *synchronous* `Vfs`. A Durable Object is
the only Cloudflare primitive with all three: one execution context, synchronous
SQLite, state that outlives the isolate. "Arbitrary numbers" is free — you name
an object, you have a graph.

**The engine is upstream, plus four patches.** The WASM bundle opens its durable
store with `RelateDb.open("opfs://<id>")`, which only touches four browser calls
and six synchronous methods. `src/opfs-shim.ts` implements exactly those over
`ctx.storage.sql`, so the stock bundle persists to Durable Object storage
unchanged — catalog, slot pool, freelist and VFS semantics all stay
upstream-owned. The four patches in `patches/` are the only engine changes, each
one small and each one verified:

| Patch | What it adds | Why the host needs it |
|---|---|---|
| 0001 | `checkpoint()` | no background checkpoint thread on wasm |
| 0002 | statement deadline on wasm | no timer thread: the budget is polled at the engine's cancellation points |
| 0003 | `errorCode` / `gqlStatus` / `stage` / `retryable` in the envelope, and `client_message` | the engine already classifies its errors; the wire should carry the classification, not a substring guess |
| 0004 | `begin` / `run` / `commit` / `rollback`, access mode, per-transaction budget | Query API v2's managed transactions |

That shim is an adapter whose far side we do not own, so the coupling is written
down and enforced: **[docs/OPFS-SHIM.md](docs/OPFS-SHIM.md)** is the contract, and
`pnpm wasm:verify` fails the build when a rebuilt bundle drifts from it (changed
exports, a new handle method, a renamed slot file), when one of the four patches
is missing from the checkout, or when the vendored bundle predates a patch.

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

**Ids are identity; names are labels.** A graph's id (`g_<ULID>`) is opaque,
immutable, and the only thing durelate addresses it by — the Durable Object name,
the OPFS store name, every URL segment. The human name is a D1 column, unique per
tenant, editable with `PATCH /graphs/:id`; renaming cannot move a byte of
storage.

**Credentials are per graph, from birth.** `POST /graphs` mints an owner token
(`ok_…`), stores only its SHA-256 in the object, and returns it once. The object
verifies every request itself — so authorization survives losing the D1 registry
entirely. An owner can mint data tokens (`dk_…`) that carry a mode
(`read` / `read_write`), a row budget, a statement budget and an optional expiry,
and can revoke them. A data token reaches statements and the schema; nothing
else.

## The three engines

An engine is chosen at creation and decides three things that cannot be changed
afterwards: the language the graph speaks, the shape of the bytes it stores, and
the format of its snapshots. So "which database" is a property of the graph, not
of the request.

### Creating a graph of a given engine

```sh
# default: relate
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"social"}'

# or name the engine
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"analytics","engine":"pglite"}'
# { "id": "g_01M8…", "name": "analytics", "engine": "pglite", "token": "ok_…" }
```

`engine` is one of `relate`, `pglite`, `sqlite`; anything else is `400`. Four
things happen, in this order:

1. **The control plane writes the intent.** A D1 row records the graph id, the
   tenant, the owner token's hash and the engine. The row is the only place the
   engine is chosen from outside; graphs created before engines existed carry
   `relate` from the column's default.
2. **The object is claimed.** The control plane binds one `Graph` class per
   engine family and forwards `POST /init` to the namespace that matches the
   engine. The object stores the claim (`tokenHash`) and the engine, and refuses
   a second claim with a different engine (`409`) — a graph cannot change
   engines any more than it can change ids.
3. **The engine opens lazily.** Nothing is instantiated at claim time. The first
   request that touches the engine (`query`, `schema`, `export`, …) calls
   `openEngine(kind, storage, id)`, which finds the factory the hosting Worker
   registered and runs it. A Worker that does not host the requested engine says
   so by name rather than opening the wrong one.
4. **Every later call is serialised.** The object keeps one queue; the engine is
   opened and used behind it, so a restore or an import cannot land between a
   statement and its audit entry.

The engine appears in `POST /graphs`, `GET /graphs`, `GET /graphs/:id`, `/info`
and the discovery document (`durelate.engines`, with each engine's dialect), so a
client can branch once at creation and never probe again. A statement may also
name its `dialect`; a mismatch is a typed error rather than a statement run in
the wrong language.

### `relate` — Cypher

Relate's wasm build (8.2 MB, 3.1 MB gzipped), vendored under `src/relate-wasm/`
and patched in four places. It is the default and the most complete.

**How it opens.** `openGraph(storage, id)` opens the engine's own durable store
at `opfs://<id>` — the name is the graph id, so the store cannot drift from the
graph. `src/opfs-shim.ts` implements the four browser calls and six synchronous
methods that store actually uses, on top of `ctx.storage.sql`, so the stock
bundle persists to the object unchanged: catalog, slot pool, freelist and VFS
semantics all stay upstream-owned. The store is two tables, `relate_files` and
`relate_chunks`, which is also what a snapshot is.

**What a statement looks like.** Cypher, with **named** parameters:

```sh
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"MATCH (p:Person {name: $n}) RETURN p.age AS age","parameters":{"n":"Ada"}}' \
  "$BASE/graphs/$ID/query"
```

**What it can do.** Managed transactions across requests (patch 0004), an
in-place restore, and a fold that is a real checkpoint (patch 0001) followed by
slot reclaim — a freed slot keeps its bytes, so the catalog is read back and the
slots it no longer names are truncated. Snapshot format `DRLI1`.

### `pglite` — PostgreSQL 18

PostgreSQL 18.3 compiled to wasm, running inside the Durable Object: real
Postgres, real SQL, real transactions. The heaviest engine and the one whose
memory ceiling shaped the host.

**How it opens.** `src/engines/pglite-fs.ts` is a POSIX filesystem over
`ctx.storage.sql` — `pglite_files` (one row per file or directory),
`pglite_pages` (one row per 8 KiB page, so a write touches only its pages),
`pglite_meta` and `pglite_pending`. Before Postgres starts, the object either
replays a staged restore from `pglite_pending`, or writes the blank cluster
shipped as `src/pglite-wasm/seed.data` one record at a time, and then starts
PGlite with a 64 MiB heap and `shared_buffers=8MB`. `initdb` cannot run in a
Worker (it execs `postgres -V`), so the cluster is initialised at build time.

**What a statement looks like.** PostgreSQL SQL, with **positional** parameters
(`$1` in the statement, an array in the request):

```sh
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"SELECT name FROM person WHERE age > $1","parameters":[30]}' \
  "$BASE/graphs/$ID/query"
```

**What it can do.** `BEGIN` … `COMMIT` across two HTTP requests, because the
PGlite session stays open between them. What it *cannot* do is restore in place:
`close()` does not release the wasm memory, and a second 64 MiB instance does not
fit beside the first in a 128 MB object, so `POST /graphs/:id/import` answers
`501` and the snapshot stays an archive. Its snapshot is `PGDATA1`; its fold is
Postgres's own `CHECKPOINT`; its cold boot is 1–4 s (3.7 s measured on a deployed
Worker) and warm queries are tens of milliseconds.

### `sqlite` — the object's own storage

No engine binary at all: the graph *is* `ctx.storage.sql`, the Durable Object's
own SQLite, exposed as a SQL source. The cheapest engine to host and the most
honest about what it is.

**How it opens.** It does not. The constructor takes the storage handle and every
statement runs against it directly, so there is no open step, no seed, no bundle
and no cold boot. The graph's tables are ordinary tables in the object; the host
reserves four prefixes so its own bookkeeping cannot be touched — `sqlite_`
(SQLite's), `_cf_` (the platform's), `_durelate_` and `durelate_` (the audit ring
and the host's tables).

**What a statement looks like.** SQLite SQL, positional parameters:

```sh
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"SELECT name FROM person WHERE age > ?","parameters":[30]}' \
  "$BASE/graphs/$ID/query"
```

**What it can and cannot do.** No managed transactions: `state.storage.sql`
refuses explicit `BEGIN`/`SAVEPOINT` and offers only a synchronous callback,
which cannot stay open while an HTTP request returns — so `/tx` answers `501`
rather than accepting the call and quietly making it non-atomic. Read-only
credentials are enforced by classifying the statement with a conservative keyword
scan outside strings and comments, because there is no read-only connection to
open; a column literally named `delete` is therefore refused. Its snapshot is
`SQLITE1`, a structured dump of DDL plus rows read from `sqlite_master`; there is
nothing to fold.

### Where they differ

| | `relate` | `pglite` | `sqlite` |
|---|---|---|---|
| dialect | `cypher` | `postgres` | `sqlite` |
| parameters | named | positional (`$1`) | positional (`?`) |
| storage | `opfs://<id>` via the shim, in `relate_files` / `relate_chunks` | POSIX filesystem in `pglite_files` / `pglite_pages` | `ctx.storage.sql` directly |
| snapshot | `DRLI1` | `PGDATA1` | `SQLITE1` |
| managed transactions | yes | yes | **no** (`501`) |
| restore in place | yes | **no** (`501`) | yes |
| fold | checkpoint + slot reclaim | `CHECKPOINT` | nothing |
| schema shape | `graph` (element types) | `relational` | `relational` |
| bundle | 3.1 MB gzipped | ~7 MB compressed | none |
| cold boot | ~200 ms | 1–4 s | instant |

What does **not** differ is the host: credentials, caps, audit, the wire
envelope, the queue, snapshot archiving to D1 + R2 and the `501`-with-a-reason
rule are the same for all three. A snapshot carries its format tag, so it can
only be restored into a graph of the engine that produced it.

`docs/ENGINES.md` documents the contract (`src/engines/types.ts`), the
capability declarations, and how to add a fourth. One is already built but not
registered: `src/duckdb-wasm/` is a locally compiled DuckDB module with an
in-thread binding, S3 signing and range reads, waiting for an engine
implementation before it becomes a `duckdb` graph.

## The wire

### Neo4j Query API v2

The graph id *is* the database name, so `/db/<id>/query/v2` runs Cypher against
that graph with any HTTP client:

```sh
# discovery document (public — what tooling probes before it has credentials)
curl -s $BASE/

# one auto-commit statement; password is the graph's owner or data token
curl -s -u "neo4j:$TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"MATCH (p:Person) RETURN p.name AS name"}' \
  "$BASE/db/$ID/query/v2"
# {"data":{"fields":["name"],"values":[["Ada"]]}}

# Bearer works too, parameters bind, and the budget is per request
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"RETURN $n AS n","parameters":{"n":42},"maxExecutionTime":250}' \
  "$BASE/db/$ID/query/v2"
```

- `GET /` — discovery (`query`, `transaction`, `neo4j_version`, `neo4j_edition`,
  `auth_config`, plus durelate's own `durelate` block). Public, and answered
  before the D1 gate so it survives an unavailable registry.
- `POST /db/:id/query/v2` — auto-commit statement. Accepts `application/json`
  and the `application/vnd.neo4j.query*` family; anything else is `415`.
- `maxExecutionTime` is **milliseconds** and is clamped by the credential's
  budget and the deployment's ceiling. `maxExecutionTimeMs` is accepted as the
  explicit spelling. (Relate's *native* HTTP surface reads seconds; durelate
  follows Neo4j's unit and documents the difference.) Read the limit below
  before relying on it in production.
- Errors are `{"errors":[{"code","message"}]}`. The code is the engine's own
  classification — `Neo.ClientError.Statement.SyntaxError`,
  `Neo.ClientError.Statement.AccessMode`,
  `Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration` — and the
  message is the one a trust boundary may show: internal failures return a fixed
  text rather than a host path.
- `/tx` routes are real managed transactions (below).

`neo4j-driver` will **not** connect: it speaks Bolt only (`neo4j://`,
`bolt://`, and the TLS variants) and has no HTTP transport. This endpoint is for
HTTP clients, `relate pull`/`push`, and anything that speaks Query API v2.

### Versioned documents

One version header, `x-durelate-version: 1`, on every JSON response, and one
document that describes the whole contract: `GET /openapi.json` (OpenAPI 3.1).
Breaking changes bump the version; additive fields do not.

### Caps

A Durable Object has 128 MB and one thread, and the engine materialises a whole
result before the reply seam — there is no cursor to abandon. So the answer is
bounded, and a request that exceeds the bound gets a typed error instead of an
out-of-memory kill:

| Cap | Default | Env | Refusal |
|---|---|---|---|
| rows per statement | 10 000 | `MAX_ROWS` | `Neo.ClientError.Statement.ResultLimitExceeded` |
| envelope bytes | 4 MiB | `MAX_ENVELOPE_BYTES` | same |
| request body | 1 MiB | `MAX_BODY_BYTES` | `Neo.ClientError.Request.EntityTooLarge` |
| statement budget | 30 s | `MAX_EXECUTION_MS` | the engine's `TransactionTimedOut…` |
| import bytes | 64 MiB | `MAX_IMPORT_BYTES` | `EntityTooLarge` |

A data token may narrow any of these; it can never widen one.

### Transactions

`POST /db/:id/query/v2/tx` opens one, `POST …/tx/:tx` runs in it, `POST
…/tx/:tx/commit` commits, `DELETE …/tx/:tx` rolls back — the same shape as the
native surface. The registry lives in the object: ids are process-local
(`tx-1`, …), an idle transaction is swept after 60 s (`TX_IDLE_MS`) on the next
tx route or the alarm, at most 32 may be open at once, and `accessMode: "READ"`
is enforced by the engine's own plan gate. A statement that fails poisons its
transaction (the engine requires a rollback), and commit says so.

## The schema system

`GET /graphs/:id/schema` answers what a graph *is*, as a versioned document. It
is built from Cypher's own surface — `SHOW CURRENT GRAPH TYPE`, `SHOW
CONSTRAINTS`, `SHOW INDEXES`, `db.labels()`, `db.relationshipTypes()`,
`db.propertyKeys()`, `db.ontology.get()` — and publishes **element types**, not a
flat label list:

```json
{
  "version": "9c1f…",
  "graph": "g_01M8…",
  "graph_type": { "specification": "{ (:`Person` => :`Resident` {`name` :: STRING NOT NULL}), … }", "parsed": true },
  "element_types": {
    "nodes": [
      { "id": "nt:Person", "kind": "node", "identifying_label": "Person",
        "labels": ["Person", "Resident"],
        "properties": [{ "key": "name", "type": "STRING", "required": true }],
        "declared": true },
      { "id": "nt:Loose", "kind": "node", "identifying_label": "Loose",
        "labels": ["Loose"], "properties": [], "declared": false }
    ],
    "relationships": [
      { "id": "rt:FOLLOWS", "kind": "relationship", "type": "FOLLOWS",
        "source": ["nt:Person"], "target": ["nt:Person"],
        "properties": [{ "key": "since", "type": "INTEGER", "required": false }],
        "declared": true }
    ]
  },
  "labels": ["Person", "Resident", "Loose"],
  "relationship_types": ["FOLLOWS"],
  "property_keys": ["name", "since"],
  "constraints": [ … ],
  "indexes": [ … ],
  "ontology": null
}
```

Three rules keep it honest:

1. **The unit is the element type.** A grant on a bare label is ambiguous — a
   node with `:Person` may also carry `:Resident`, and a grant on `:Resident`
   would silently cover it. An element type carries its implied labels and, for
   relationships, its endpoints, so a grant cannot widen by accident. This is
   exactly Cypher's own model (`SHOW CURRENT GRAPH TYPE`), which is why a future
   ACL engine can be built against it without inventing a second schema.
2. **Types are declared or absent.** A property is `ANY` unless the graph type
   or a `*_PROPERTY_TYPE` constraint says otherwise. Cypher's catalog carries no
   types, and inferring them by sampling is a scan that changes without DDL.
3. **Counts are opt-in** (`?counts=true`) because counting is a scan, and they
   never enter the version.

`x-durelate-schema-version` is the sha256 of the schema-bearing document. Two
reads of an unchanged schema agree; a new label, type, constraint, index or
ontology moves it. A graph with no graph type still publishes its catalog labels
as `declared: false` element types — addressable, with nothing guessed.

## API

| Route | Credential | Purpose |
|---|---|---|
| `POST /tenants` | operator | Create a tenant; the key is shown once. |
| `GET /tenants` | operator | List tenants. |
| `DELETE /tenants/:id` | operator | Delete a tenant (`?force` with graphs). |
| `POST /graphs` | tenant | Mint a graph. `{name?, engine?: "relate" \| "pglite" \| "sqlite"}` → `{id, name, engine, token}`. |
| `GET /graphs` | tenant | This tenant's graphs (operator: every graph). |
| `GET /graphs/:id` | owner, data | Size, readiness, token and transaction counts. |
| `PATCH /graphs/:id` | owner | Rename. Nothing in storage moves. |
| `DELETE /graphs/:id` | owner | Archive a `pre-delete` image, then destroy. |
| `POST /graphs/:id/wipe` | owner | Archive, then drop the engine's tables. Identity and tokens survive. |
| `POST /graphs/:id/query` | owner, data | One statement → wire envelope. |
| `POST /graphs/:id/script` | owner, data | Many statements → array of envelopes. |
| `GET /graphs/:id/schema` | owner, data | The schema document (`?counts=true`). |
| `GET /graphs/:id/audit` | owner | The query ring (`?since=`, `?limit=`). |
| `GET /graphs/:id/events` | owner | Control-plane events from D1. |
| `POST /graphs/:id/checkpoint` | owner | Fold the WAL now. |
| `POST /graphs/:id/export` | owner | Snapshot to D1 + R2 → record. |
| `POST /graphs/:id/import` | owner | `{snapshotId}` → restore, archiving the pre-image (`501` for `pglite`). |
| `GET /graphs/:id/snapshots` | owner | Snapshot history. |
| `GET /graphs/:id/snapshots/:sid` | owner | Download an image (`x-durelate-sha256`). |
| `DELETE /graphs/:id/snapshots/:sid` | owner | Purge a snapshot. |
| `POST /graphs/:id/tokens` | owner | Mint a data token. |
| `GET /graphs/:id/tokens` | owner | List data tokens (never secrets). |
| `DELETE /graphs/:id/tokens/:tid` | owner | Revoke a data token. |
| `POST /graphs/:id/prune` | operator | Drop an inert registry row. |
| `POST /graphs/adopt` | operator | Re-register a live object. |
| `POST /db/:id/query/v2` | owner, data | Query API v2 statement, in the graph's dialect. |
| `POST /db/:id/query/v2/tx…` | owner, data | Managed transactions (`relate` only; `501` elsewhere). |
| `GET /`, `/service`, `/openapi.json` | none | Discovery, route map, contract. |

## Durability

**Folding the WAL.** `POST /graphs/:id/checkpoint` folds the write-ahead log into
the snapshot:

```sh
curl -s -X POST "$BASE/graphs/$ID/checkpoint" -H "authorization: Bearer $TOKEN"
# {"id":"g_…","before":270745,"after":76447,"folded":194298}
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

Folding is host-driven, because the wasm build has no timer thread:

- **size budget** — a write that pushes the store past 256 KB since the last fold
  folds immediately;
- **alarm backstop** — the first write after a fold arms a 60-second alarm, so a
  graph written once and then left alone still folds (and an untouched graph's
  alarm does nothing);
- **before every export**, and on `POST /graphs/:id/checkpoint`.

Exports use the live-slot set, so an image is the graph, not the graph plus its
history: the social graph exports as ~5 files / 77 KB instead of 65 files /
350 KB, and restores byte-exact.

**Restores are atomic with respect to use.** Every engine-touching request runs
on one queue inside the object, so a restore cannot land between an open's
`await` and its assignment. Import closes every transaction, drops the engine,
replaces the tables, and the next query reopens — it never sees a half-restored
store.

**Destroying and importing archive first.** `DELETE /graphs/:id` writes a
`pre-delete` image; `POST …/import` writes a `pre-import` image of what it
replaces. Both are addressable by id after the operation and purgeable with
`DELETE …/snapshots/:sid`; they expire after 30 days, swept on the next write.

## Audit

Every statement leaves an entry in the graph's ring — the last 1 000:

```
ts · principal (owner, or dk_<id>) · mode · statement head (256 chars) · sha256(statement + params) · rows · elapsed_ms · error code
```

Parameter **values** are never stored: they are where an agent puts the emails,
ids and tokens the product exists to protect. The hash is stable across key
order, so the same call is correlatable without keeping its content.
`GET /graphs/:id/audit?since=<seq>` pages it. Control-plane events — created,
renamed, exported, imported, deleted, checkpointed, token minted/revoked — go to
D1 instead, where they outlive the graph, and are readable at
`GET /graphs/:id/events`.

## A social graph, end to end

`scripts/social-graph.mjs` mints a graph, seeds 36 people / 165 follows / 102
posts / 287 likes through Query API v2, then runs the queries you would actually
want:

```sh
pnpm dev                                   # local stack on 127.0.0.1:8787
DURELATE_TENANT_KEY=tk_… pnpm social-graph  # mints a graph, prints its token once
DURELATE_URL=… node scripts/social-graph.mjs --id g_… --token ok_…
```

Seeding is five statements, not five hundred requests — each `UNWIND`s a
parameter array and writes the whole collection at once. That is what parameters
are for: the graph is data, not DDL.

Measured locally:

| | |
|---|---|
| Most followed | `edsger-dijkstra` 17, `barbara-liskov` 16, `grace-hopper` 13 |
| Mutual follows | 19 pairs |
| Farthest reachable from `ada-lovelace` | 3 hops |
| City density | Bogotá 23 internal follows, Nairobi 22, Montreal 2 |
| Snapshot | ~77 KB image, archived to D1 + R2 |

## Build and run

```sh
pnpm install
pnpm dev            # wrangler dev on 127.0.0.1:8787 (local D1 + R2 emulation)
pnpm typecheck      # tsc + the shim/patch contract gate
pnpm test           # all three layers
```

The tests are three layers, each proving something the others cannot:

| Command | Where it runs | What it proves |
|---|---|---|
| `pnpm test:unit` | bun | the pure parts: the graph-type parser, ids/tokens, caps, the v2 translation, audit hashing, the schema document |
| `pnpm test:workerd` | workerd, in-process | the real object: shim, catalog, image round-trip, schema derivation, tokens, transactions, timeout, audit — real DO SQLite and the real wasm |
| `pnpm test:blackbox` | against a URL | the wire: mint → query → schema → caps → tx → export/import → delete, as a client sees it, for all three engines. The statement-timeout case lives in the workerd layer only: it is the one behaviour that differs between a local runtime and a deployed Worker (see the limits). |

`pnpm test:blackbox` needs a running stack (`pnpm dev`, or `DURELATE_URL`).

### Deploying

```sh
DURELATE_ADMIN_TOKEN=… pnpm deploy
```

The stack (`alchemy.run.ts`) provisions the R2 bucket, the D1 database, the
Durable Object class and the Worker. State lives in the Cloudflare state store,
so a deploy is reproducible from any machine — including CI, where nothing but a
Cloudflare token exists. `DURELATE_STATE=local` falls back to `.alchemy/state`
for a laptop that would rather not bootstrap one.

CI (`.github/workflows/ci.yml`) runs typecheck, the contract gate and all three
test layers on every push and pull request, then deploys `main`. A pull request
deploys a preview stage and destroys it when the PR closes
(`.github/workflows/preview.yml`), if the Cloudflare secrets are present.

A stack deployed with `DURELATE_STATE=local` can be torn down one request at a
time — `alchemy destroy` issues its deletes in a burst, and one `429` fails the
run and skips everything behind it:

```sh
python3 scripts/teardown.py                       # dry run: what it would delete
python3 scripts/teardown.py --apply --gap 8       # worker → bucket objects → bucket → D1
```

Every step is idempotent (a `404` is done), so a throttled run can simply be
re-run.

### Rebuilding the engine

`relate/` is not part of this repo. Clone it at the commit pinned in
`src/relate-wasm/MANIFEST.json`, apply the four patches, and build:

```sh
git clone git@github.com:relatedb/relate.git
cd relate && git checkout 78e218e2   # see MANIFEST.json → relateCommit
for patch in ../patches/0*.patch; do git apply "$patch"; done
bash scripts/build-wasm.sh --mode release
cd .. && pnpm wasm:sync
```

The vendored bundle is the **release** build (~8 MB). Upgrading Relate itself —
re-applying the patches, reading a contract failure, and what to do about it — is
[docs/OPFS-SHIM.md §7](docs/OPFS-SHIM.md).

## Known limits

- **Capabilities differ by engine, and the wire says so.** A `pglite` graph
  cannot restore in place: its wasm memory is not released by `close()`, and two
  64 MiB instances do not fit in a 128 MB object, so the host answers `501` and
  the snapshot stays an archive. Its cold boot is ~1–4 s (a real Postgres
  starting), and it holds one instance per object. A `sqlite` graph has no
  managed transactions: `state.storage.sql` refuses `BEGIN`/`SAVEPOINT` and
  offers only a synchronous callback, which cannot stay open across two HTTP
  requests, so it answers `501` rather than pretending. Its read-only
  credentials are enforced by classifying the statement (a conservative keyword
  scan outside strings and comments) because there is no read-only connection to
  open — so a column literally named `delete` is refused. Both SQL engines take
  positional parameters (an array); Cypher's are named. `/info` and discovery
  publish the engine and its dialect, so a consumer can branch once.
- **The statement budget cannot fire in production.** This is the sharpest
  limit in the system, and it was measured, not guessed. The wasm build has no
  timer thread, so the budget is enforced inline at the engine's cancellation
  points, against a host clock (`performance.now()`, patch 0002). Locally that
  works: a 1 ms budget cancels a million-row `UNWIND` in 48 ms. **On Cloudflare
  a Worker freezes time for the duration of a request**, so neither
  `performance.now()` nor `Date.now()` advances inside a CPU-bound statement —
  the same query with a 1 ms budget runs to completion (1.9 s live) and returns
  its result. The real bound there is the platform's own CPU limit, which
  resets the isolate (`Durable Object's isolate exceeded its memory limit and
  was reset`); the graph survives, the request does not. So: the deadline is
  correct and enforced wherever the clock advances (local dev, `workerd` under
  test, any future Worker Loader or container host), and is inert on Workers
  today. Making it real needs the engine in a separate execution context —
  which costs the synchronous storage model, because a sandbox cannot reach
  `ctx.storage.sql`, so every query would become export → run → import.
- **Folding needs the host.** No timer thread means no automatic fold on a
  cadence: the object arms an alarm, and an alarm is the only clock it has.
- **One writer.** A Durable Object is single-threaded, so statements serialise
  inside a graph. That is the engine's own model, and it is why the transaction
  registry needs no locks — but it also means one slow statement delays the next.
- **Import replaces, it does not merge.** It is reversible through the
  `pre-import` image, not incremental.
- **Storage is reported, not enforced.** A write cannot be refused
  mid-statement without a transaction to unwind, so `GET /graphs/:id` reports
  bytes and the caller alerts on them.
- **The registry is best-effort.** A graph row can drift from its object (a
  create that dies between the claim and the flip leaves a `pending` row). It is
  visible and prunable; authorization never depends on it.
- **The schema is a document, not a policy engine.** It publishes element types,
  constraints, indexes and the ontology so an ACL can be built against them. v1
  enforces mode and caps, not per-label grants — that integration is out of
  scope here, by decision.
- **No Bolt, no `.rl` bundles.** The data plane is HTTP Query API v2. Snapshots
  are durelate's own `DRLI1` image; `relate pull`/`push` reach a graph through
  the v2 endpoint, not through a bundle.
- **`SHOW CURRENT GRAPH TYPE` must be parseable.** The parser reads the
  engine-printed specification. An unreadable form never fails the route — the
  document says `parsed: false` and carries the specification verbatim — but the
  element types are then absent until the parser learns the form.
