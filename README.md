# DuRelate

DuRelate runs relational and graph databases on Cloudflare. Each database lives
in its own Durable Object, and one of four engines answers its queries: Relate
for Cypher graphs, PostgreSQL 18 or SQLite for relational data, or DuckDB, which
can also mount another database and join across both. Every database speaks the same HTTP
wire, and every snapshot is archived in D1 and mirrored in R2.

| engine | kind | what runs |
|---|---|---|
| `relate` | graph (Cypher) | Relate's wasm build, vendored and patched |
| `pglite` | relational (PostgreSQL) | PostgreSQL 18.3 compiled to wasm |
| `sqlite` | relational (SQLite) | the Durable Object's own storage |
| `duckdb` | relational + files (DuckDB) | DuckDB 1.4 compiled to wasm, built here |

The engine is chosen when a database is created and never changes. Everything
around it is the same for all four: ids and credentials, caps and audit,
snapshots and the wire.

**Contents**

- [Deploy](#deploy) · [Quickstart](#quickstart) · [Concepts](#concepts)
- [Engines](#engines) · [Wire](#wire) · [API](#api) · [Schema documents](#schema-documents)
- [Snapshots and durability](#snapshots-and-durability) · [Limits](#limits)
- [Operations](#operations) · [Development](#development) · [Design notes](#design-notes)

## Deploy

`pnpm deploy` provisions one D1 database, one R2 bucket and **five Workers**:

| Worker | Role | Script |
|---|---|---|
| `durelate-api` | control plane: tenants, registry, routing, snapshots | `src/worker.ts` |
| `durelate-relate` | hosts `Graph` with the `relate` engine | `src/workers/relate.ts` |
| `durelate-pglite` | hosts `Graph` with the `pglite` engine | `src/workers/pglite.ts` |
| `durelate-sqlite` | hosts `Graph` with the `sqlite` engine | `src/workers/sqlite.ts` |
| `durelate-duckdb` | hosts `Graph` with the `duckdb` engine | `src/workers/duckdb.ts` |

Worker names carry the stage suffix (e.g. `durelate-relate-live-orchid-…`). The
control plane binds each engine Worker's `Graph` class **across scripts** and
routes a request by the database's engine, which it caches per isolate because it
never changes.

```
                  ┌──────────────────────────────┐
  client ────────►│ durelate-api   (control)     │──► D1  tenants, registry,
                  │ /tenants /graphs /db/:id/... │       snapshots, events
                  └──────────────┬───────────────┘──► R2  snapshot mirror
                                 │  Durable Object binding,
                                 │  one namespace per engine
            ┌────────────────────┼────────────────────┐
            ▼                    ▼                    ▼
     durelate-relate      durelate-pglite      durelate-sqlite
       Graph DO             Graph DO             Graph DO
       relate wasm        PostgreSQL 18.3      object SQLite
```

One Worker per engine is a bundle constraint rather than a preference. Relate's
wasm is 3.1 MB gzipped, PGlite's assets about 7 MB and DuckDB's module 6.3 MB. A
Worker script is a single bundle, so co-hosting them would make every engine pay
for every other engine's cold start.

```sh
pnpm install
DURELATE_ADMIN_TOKEN=… pnpm deploy
# prints: url, bucketName, databaseId, engines {relate, pglite, sqlite}
```

Deployment state lives in the Cloudflare state store, so a deploy is reproducible
from any machine, including CI where nothing but a Cloudflare token exists.
`DURELATE_STATE=local` keeps state in `.alchemy/state` instead.

For local work, `pnpm dev` runs **one** script (`src/workers/all.ts`) that
registers all four engines and a single `GRAPH` namespace, on
`127.0.0.1:8787` with `ADMIN_TOKEN=local-operator-token`. The routing code is the
same; there is one binding instead of four.

## Quickstart

```sh
BASE=https://durelate-api-…           # printed by `pnpm deploy`
ADMIN=$DURELATE_ADMIN_TOKEN           # operator credential

# an operator creates a tenant; the key is shown once and mints databases
curl -s -X POST $BASE/tenants -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d '{"name":"acme"}'
# {"id":"t_…","name":"acme","key":"tk_…"}
```

A tenant creates a database, naming the engine. The owner token is returned once
and is the credential for everything below.

```sh
# a graph database (the default engine)
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"social"}'

# a PostgreSQL database
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"analytics","engine":"pglite"}'

# a SQLite database
curl -s -X POST $BASE/graphs -H "authorization: Bearer tk_…" \
  -H 'content-type: application/json' -d '{"name":"ledger","engine":"sqlite"}'
# {"id":"g_01M8…","name":"ledger","engine":"sqlite","token":"ok_…"}
```

Each answers in its own dialect on the same route:

```sh
# Cypher
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"RETURN 1 + 2 AS sum"}' "$BASE/graphs/$ID/query"

# PostgreSQL, positional parameters
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"SELECT $1::int * 2 AS doubled","parameters":[21]}' \
  "$BASE/graphs/$ID/query"

# SQLite, positional parameters
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"SELECT ? * 2 AS doubled","parameters":[21]}' \
  "$BASE/graphs/$ID/query"
```

Neo4j clients can also use Query API v2, where the database id is the database
name:

```sh
curl -s -u "neo4j:$TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"RETURN 1 + 2 AS sum"}' "$BASE/db/$ID/query/v2"
# {"data":{"fields":["sum"],"values":[[3]]}}
```

`scripts/social-graph.mjs` runs a full example — 36 people, 165 follows, 102
posts, 287 likes — through Query API v2:

```sh
DURELATE_TENANT_KEY=tk_… pnpm social-graph
DURELATE_URL=$BASE node scripts/social-graph.mjs --id g_… --token ok_…
```

## Concepts

**Database.** A database is the unit everything else hangs off: it is one Durable
Object with one id, one set of credentials and one snapshot history. The HTTP API
calls it a *graph* (`/graphs/:id`, ids `g_<ULID>`) because that is what the
project started as. The name is stable, and the engine decides whether the thing
it names is a graph.

**Engine.** An engine is chosen when the database is created and cannot change
afterwards. It decides the language, the bytes on disk and the snapshot format, so
changing it means creating a new database. See [Engines](#engines).

**Id and name.** The id is opaque, immutable, and the only thing addressed —
it is the Durable Object name, the store name and the URL segment. The name is a
D1 column, unique per tenant, editable with `PATCH /graphs/:id`. Renaming moves
no bytes.

**Credentials.** There are four credentials, and all of them are hashed inside the
object so that authorization survives losing the D1 registry entirely:

| credential | prefix | minted by | reaches |
|---|---|---|---|
| operator token | — | deployment (`DURELATE_ADMIN_TOKEN`) | tenants |
| tenant key | `tk_` | `POST /tenants` | creating databases |
| owner token | `ok_` | `POST /graphs` | everything about one database |
| data token | `dk_` | `POST /graphs/:id/tokens` | statements and schema, narrowed |

A data token carries a mode (`read` / `read_write`), a row budget, a statement
budget and an optional expiry. It can narrow any cap; it can never widen one.

**Caps.** A Durable Object has 128 MB and one thread, and the engine materialises
a whole result before the reply seam — there is no cursor to abandon. So answers
are bounded:

| cap | default | env | refusal |
|---|---|---|---|
| rows per statement | 10 000 | `MAX_ROWS` | `Neo.ClientError.Statement.ResultLimitExceeded` |
| envelope bytes | 4 MiB | `MAX_ENVELOPE_BYTES` | same |
| request body | 1 MiB | `MAX_BODY_BYTES` | `Neo.ClientError.Request.EntityTooLarge` |
| statement budget | 30 s | `MAX_EXECUTION_MS` | the engine's `TransactionTimedOut…` |
| import bytes | 64 MiB | `MAX_IMPORT_BYTES` | `EntityTooLarge` |

**Snapshot.** A snapshot is the database's bytes in its engine's own format. It is
archived to D1 and mirrored in R2. See
[Snapshots and durability](#snapshots-and-durability).

## Engines

An engine owns a query language and the bytes it stores them in. The host owns
everything else: identity, credentials, caps, audit, snapshots, the queue and the
wire.

### Creating a database of a given engine

`POST /graphs` takes `{"name"?, "engine"?}`. The `engine` field is one of
`relate`, `pglite`, `sqlite` or `duckdb`; anything else is refused with `400`. Four things
happen, in order:

1. **The control plane writes the intent.** A D1 row records the id, tenant,
   owner token hash and engine. The row is the only place the engine is chosen
   from outside; databases created before engines existed carry `relate` from the
   column's default.
2. **The object is claimed.** The control plane forwards `POST /init` to the
   namespace for that engine. The object stores the claim and the engine, and
   refuses a second claim naming a different engine (`409`).
3. **The engine opens lazily.** Nothing is instantiated at claim time; the first
   request that touches the engine calls `openEngine(kind, storage, id)`, which
   runs the factory the hosting Worker registered. A Worker that does not host
   the requested engine says so by name.
4. **Calls are serialised.** The object keeps one queue, so a restore or import
   cannot land between a statement and its audit entry.

The engine is published in `POST /graphs`, `GET /graphs`, `GET /graphs/:id`,
`/info` and discovery (`durelate.engines`, with each engine's dialect). A
statement may also name its `dialect`; a mismatch is a typed error rather than a
statement run in the wrong language.

### `relate` — graph, Cypher

The `relate` engine is Relate's wasm build — 8.2 MB, or 3.1 MB gzipped — vendored
under `src/relate-wasm/` and patched in four places. It is the default engine.

**Opens.** `openGraph(storage, id)` opens the engine's own durable store at
`opfs://<id>`, where the name is the database id. `src/opfs-shim.ts` implements
the four browser calls and six synchronous methods that store uses, on top of
`ctx.storage.sql`, so the stock bundle persists to the object unchanged. The
store is two tables, `relate_files` and `relate_chunks` — which is also what a
snapshot is.

**Statements.** Cypher with **named** parameters:

```json
{"statement":"MATCH (p:Person {name: $n}) RETURN p.age AS age","parameters":{"n":"Ada"}}
```

**Capabilities.** Managed transactions across requests, in-place restore, and a
fold that is a real checkpoint followed by slot reclaim. Snapshot format `DRLI1`.

### `pglite` — relational, PostgreSQL 18

The `pglite` engine is PostgreSQL 18.3 compiled to wasm and running inside the
Durable Object. It is real Postgres, which means real SQL and real transactions.

**Opens.** `src/engines/pglite-fs.ts` is a POSIX filesystem over
`ctx.storage.sql` — `pglite_files` (one row per file or directory),
`pglite_pages` (one row per 8 KiB page), `pglite_meta`, `pglite_pending`. Before
Postgres starts, the object replays a staged restore from `pglite_pending` or
writes the blank cluster shipped as `src/pglite-wasm/seed.data`, one record at a
time, then starts PGlite with a 64 MiB heap and `shared_buffers=8MB`. `initdb`
cannot run in a Worker (it execs `postgres -V`), so the cluster is initialised at
build time.

**Statements.** PostgreSQL SQL with **positional** parameters (`$1`, an array in
the request):

```json
{"statement":"SELECT name FROM person WHERE age > $1","parameters":[30]}
```

**Capabilities.** `BEGIN` … `COMMIT` across two HTTP requests, because the
session stays open between them. It cannot restore in place: `close()` does not
release the wasm memory and a second 64 MiB instance does not fit beside the
first, so `POST /graphs/:id/import` answers `501` and the snapshot stays an
archive. Snapshot format `PGDATA1`; fold is Postgres's `CHECKPOINT`; cold boot is
1–4 s (3.7 s measured on a deployed Worker), warm queries tens of milliseconds.

### `sqlite` — relational, SQLite

There is no engine binary. The database *is* `ctx.storage.sql`, the Durable
Object's own SQLite, exposed as a SQL source. There is nothing to download,
nothing to seed and nothing to boot.

**Opens.** It does not. The constructor takes the storage handle and every
statement runs against it. The database's tables are ordinary tables in the
object; the host reserves four prefixes so its bookkeeping cannot be touched:
`sqlite_` (SQLite's), `_cf_` (the platform's), `_durelate_` and `durelate_`.

**Statements.** SQLite SQL with positional parameters (`?`):

```json
{"statement":"SELECT name FROM person WHERE age > ?","parameters":[30]}
```

**Capabilities.** No managed transactions: `state.storage.sql` refuses explicit
`BEGIN`/`SAVEPOINT` and offers only a synchronous callback, which cannot stay
open while an HTTP request returns — so `/tx` answers `501` rather than
pretending. Read-only credentials are enforced by classifying the statement with
a conservative keyword scan outside strings and comments, because there is no
read-only connection to open; a column literally named `delete` is refused.
Its snapshot format is `SQLITE1`, a structured dump of DDL plus rows read from
`sqlite_master`. There is nothing to fold.

### `duckdb` — relational, and a second database can be mounted

DuckDB 2.0.1 LTS compiled to wasm. It is the only engine here that is also a
*federation* engine: it can mount another database's file and join across both
in one statement, which is how two durelate databases read and write each other.

**Opens.** The module is instantiated in-thread — no Web Worker, no fetch for the
binary — and driven through DuckDB's own C API. The graph's file lives in the
object's SQLite as `duckdb_files` plus `duckdb_chunks`, 128 KiB at a time, and a
fold is a `CHECKPOINT` followed by writing the file image back. Direct IO is what
makes that a real snapshot: through DuckDB's page buffer a checkpoint writes its
data blocks and then loses the header block in a frame that is never flushed, so
the file still describes the database as it was opened.

**Statements.** DuckDB SQL with positional parameters, which are **bound**
through a prepared statement rather than pasted into the text — a string
parameter cannot end a literal or a statement:

```json
{"statement":"SELECT city FROM people WHERE age > ?","parameters":[30]}
```

**Mounting another database.** `POST /graphs/:id/attach` takes a peer id and a
credential for that peer. The object fetches the peer's snapshot itself — egress
belongs to the host, and DuckDB never touches the network — and mounts it:

```sh
# read-only, with a read token
curl -s -X POST $BASE/graphs/$BETA/attach -H "authorization: Bearer $BETA_OWNER" \
  -d '{"peer":"'$ALPHA'","token":"dk_…","as":"alpha"}'

# writable, with the peer's owner token
curl -s -X POST $BASE/graphs/$BETA/attach -H "authorization: Bearer $BETA_OWNER" \
  -d '{"peer":"'$ALPHA'","token":"ok_…","as":"alpha","writable":true}'

curl -s -H "authorization: Bearer $BETA_OWNER" -H 'content-type: application/json' \
  -d '{"statement":"SELECT city, people FROM alpha.city"}' $BASE/graphs/$BETA/query
```

A writable mount is a copy, not a lock: writes land in the mounting object's
bytes, and `POST /graphs/:id/attach/:name/flush` sends them home. The peer
accepts them only if its own bytes still hash to what was mounted — a stale
mount gets `409` instead of overwriting work it never saw. A mount is a handle
in memory, so it does not survive the object restarting; the peer's file is
untouched until a flush.

**Capabilities.** Real transactions (`BEGIN` … `COMMIT` across requests), and a
restore that lands in place: the module is reused and only the connection and
file images are replaced. Its snapshot format is `DUCKDB1` — a length-prefixed
container of the database file, because base64 in JSON would spend a third of
the import budget on inflation.

**Not in this build.** No HTTP filesystem: `INSTALL httpfs` fails, dynamic
extension loading is off, and DuckDB cannot sign a request. Remote files are
served by the host instead (`prefetch`, `attachRemote` in
`src/duckdb-wasm/bindings.ts`), one range at a time, with S3 SigV4 computed with
`crypto.subtle` — which is where an access-control decision belongs.

### Federation — joining across live databases

`duckdb` can also hold a **link** to another database, which is a different thing
from the mount above. A mount copies bytes; a link copies nothing. Before each
statement, the host asks every peer the statement mentions for the rows of the
relations it names, and the peer answers from its own store at that moment. The
rows land in an in-memory catalog, DuckDB joins them, and the catalog is gone
when the object is evicted.

```sh
curl -s -X POST $BASE/graphs/$LAKE/federate -H "authorization: Bearer $LAKE_OWNER" \
  -d '{"peer":"'$WAREHOUSE'","engine":"sqlite","token":"'$WAREHOUSE_OWNER'","as":"warehouse"}'

curl -s -X POST $BASE/graphs/$LAKE/query -H "authorization: Bearer $LAKE_OWNER" \
  -H 'content-type: application/json' \
  -d '{"statement":"SELECT c.email, sum(o.amount) FROM warehouse.customers c JOIN warehouse.orders o ON o.customer_id = c.id GROUP BY c.email"}'
```

`engine` is required because an object is given the namespaces bound to the
Worker that hosts it: it has to know which script hosts the peer. The `token` is
the peer's own credential, held in memory for as long as the link lasts and never
written down.

A relation is whatever the peer's engine says it is. A relational engine has
tables. A graph has two kinds of element type, so `Person` is one row per node
and `FOLLOWS` is one row per edge, with `source` and `target` — which is what
makes a graph joinable to itself and to a warehouse.

**Writes are SQL too, and they land on the owner.** DuckDB runs a statement to
completion inside wasm and cannot await from there, so a write cannot reach the
peer *during* the statement. It reaches it immediately after: the host re-reads
the relations the statement touched, works out what was added, removed and
changed, and sends only that to the database that owns the rows, which applies it
in its own dialect.

```sql
INSERT INTO warehouse.customer_scores (email, spend, orders, followers, tier)
WITH spend AS (…), social AS (…), scores AS (…)
SELECT email, spend, orders, followers, tier FROM scores
ON CONFLICT (email) DO UPDATE SET spend = excluded.spend, tier = excluded.tier;

UPDATE social.Person SET spend = s.spend, tier = s.tier
FROM (… SELECT email, spend, tier FROM scores) s
WHERE social.Person.email = s.email;
```

The second statement is the one worth reading twice: it is SQL, and what lands is
Cypher. The graph's engine turns "these rows changed" into `MATCH (n:Person)
WHERE id(n) = … SET …`, so the analytics database never learns that `Person` is a
label and the graph never learns SQL. That translation is the engine's, which is
why the host does not have to know any dialect but DuckDB's.

Two things follow from a diff needing to identify a row:

- **A relation without a key is read-only.** The host refuses the write rather
  than guessing which row moved. A graph node's key is its id, a table's is its
  primary key, and a table without one cannot be written through a link.
- **A graph is writable only where its type declares the properties.** A
  relation's columns are the properties its rows carry, so `spend` is not a
  column until some node has one — and an `UPDATE` cannot name a column that does
  not exist. Declaring the element type is what makes the write possible.

The peer applies the change set inside one transaction when its engine has one,
so a `relate` or `pglite` write is all or nothing. `sqlite` cannot: its storage
refuses to hold a transaction open across statements, so its rows land one at a
time and a retry needs an upsert rather than an insert.

There is also an explicit form, `POST /graphs/:id/federate/:name/apply`, which
sends one statement and one parameter set per row. It is what a write-back is
when the caller would rather say it than infer it.

### Peers — writing through a live link

A federated link cannot do two things, both because the write happens after the
statement: a statement cannot write to the peer *while it runs*, and no
transaction can span two databases. `duckdb` has a third kind of link that can,
over quack, DuckDB's own client/server protocol.

A mount copies bytes. A federated link copies rows. A **peer** copies nothing and
sends the statement: the other object's catalog answers it, with its own
transaction manager behind it.

```sh
# the owner's token, then attach
TOKEN=$(curl -s $BASE/graphs/$WAREHOUSE/quack/token -H "authorization: Bearer $WAREHOUSE_OWNER" | jq -r .token)

curl -s -X POST $BASE/graphs/$ANALYST/peer -H "authorization: Bearer $ANALYST_OWNER" \
  -d '{"alias":"warehouse","url":"quack:'"$HOST"':443","token":"'"$TOKEN"'",
       "headers":{"X-Durelate-Graph":"'"$WAREHOUSE"'"}}'

curl -s -X POST $BASE/graphs/$ANALYST/query -H "authorization: Bearer $ANALYST_OWNER" \
  -H 'content-type: application/json' \
  -d '{"statement":"INSERT INTO warehouse.shipment VALUES (3, '\''Algeciras'\'')"}'
```

The row is in the warehouse when the statement returns, and `BEGIN` … `ROLLBACK`
around it leaves nothing behind — on the other object.

The header is not a detail. Quack's client posts to `/quack` on the host it was
given and carries no graph in the URL, so the graph travels in a header the
client's secret adds. That is why `POST /quack` is a root route and why no part
of quack had to be changed to address one object among many.

### A graph, reached as a graph

Quack is DuckDB talking to DuckDB. A `duckdb` object can also reach a `relate`
object — not for its catalog, but for its engine: `cypher()` is a table function
inside the wasm module, and the statement it carries runs on the graph that owns
the data.

```sh
curl -s -X POST $BASE/graphs/$ANALYST/peer -H "authorization: Bearer $ANALYST_OWNER" \
  -d '{"alias":"social_graph","url":"'"$BASE"'/graphs/'"$SOCIAL"'","token":"'"$SOCIAL_OWNER"'"}'
```

```sql
SELECT p.email, o.spend
FROM cypher('https://…/graphs/g_…', '
     MATCH (p:Person) OPTIONAL MATCH (p)<-[:FOLLOWS*1..2]-(f)
     RETURN p.email AS email, count(DISTINCT f) AS reachable') AS p
JOIN orders.orders o USING (email);
```

The scheme is the whole test: `quack:` attaches a catalog, `http(s)://` hands
over a statement. The token never appears in the SQL — `POST /peer` installs a
DuckDB secret scoped to the graph's URL, and `cypher()` finds it by address.

What a graph link buys over a federated one: the traversal is the graph's own, so
`[:FOLLOWS*1..2]` is a pattern instead of a recursive join; and a write is the
graph's, so `MERGE` runs there during the statement and there is no diff to
re-read. What it costs: the statement is Cypher, so its result is rows the graph
chose to project — you cannot join *inside* it, only afterwards.

Two things about the transport are worth knowing. DuckDB's HTTP client is
synchronous, and a Worker has nothing to block on — so the module suspends the
wasm stack on `fetch` with JSPI, and only statements that can reach a peer take
that path. And a peer is a link, not a snapshot: it is held in memory, and an
object that restarts has to be told to attach again.

`examples/federation/` runs the whole thing — a warehouse, a social graph and an
analytics database, joined in one statement and written back to both.

`examples/four-engines/` is the wider version: one DuckDB database reading all
four engines at once — a graph, Postgres, SQLite and another DuckDB — joined in a
single statement and written back to each in the form that store understands. It
reaches the graph twice, once as rows and once as a graph, to show the
difference.

### Comparison

| | `relate` | `pglite` | `sqlite` | `duckdb` |
|---|---|---|---|---|
| kind | graph | relational | relational | relational |
| dialect | `cypher` | `postgres` | `sqlite` | `duckdb` |
| parameters | named | positional (`$1`) | positional (`?`) | positional (`?`) |
| storage | `opfs://<id>` via the shim, `relate_files` / `relate_chunks` | `pglite_files` / `pglite_pages` | `ctx.storage.sql` directly | `duckdb_files` / `duckdb_chunks` |
| snapshot | `DRLI1` | `PGDATA1` | `SQLITE1` | `DUCKDB1` |
| managed transactions | yes | yes | **no** (`501`) | yes |
| restore in place | yes | **no** (`501`) | yes | yes |
| mount a peer's snapshot | **no** (`501`) | **no** (`501`) | **no** (`501`) | yes |
| link a live peer | **no** (`501`) | **no** (`501`) | **no** (`501`) | yes |
| attach a peer over quack | **no** (`501`) | **no** (`501`) | **no** (`501`) | yes |
| run Cypher on a peer graph | **no** (`501`) | **no** (`501`) | **no** (`501`) | yes |
| fold | checkpoint + slot reclaim | `CHECKPOINT` | nothing | `CHECKPOINT` |
| schema shape | `graph` | `relational` | `relational` | `relational` |
| bundle | 3.1 MB gzipped | ~7 MB compressed | none | 6.2 MB gzipped |
| cold boot | ~200 ms | 1–4 s | instant | ~150 ms |

`docs/ENGINES.md` documents the contract (`src/engines/types.ts`), the capability
declarations, and how to add an engine.

## Wire

### Query API v2

The database id is the database name, so `/db/<id>/query/v2` accepts any HTTP
client. Owner and data tokens work as the password (basic auth) or as a bearer
token.

```sh
# auto-commit statement
curl -s -u "neo4j:$TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"MATCH (p:Person) RETURN p.name AS name"}' \
  "$BASE/db/$ID/query/v2"
# {"data":{"fields":["name"],"values":[["Ada"]]}}

# bearer, parameters, per-request budget in milliseconds
curl -s -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"statement":"RETURN $n AS n","parameters":{"n":42},"maxExecutionTime":250}' \
  "$BASE/db/$ID/query/v2"
```

- `POST /db/:id/query/v2` — one statement. Accepts `application/json` and the
  `application/vnd.neo4j.query*` family; anything else is `415`.
- `maxExecutionTime` is **milliseconds**, clamped by the credential's budget and
  the deployment ceiling (`maxExecutionTimeMs` is the explicit spelling). See
  [Limits](#limits) before relying on it.
- Errors are `{"errors":[{"code","message"}]}`. The code is the engine's own
  classification (`Neo.ClientError.Statement.SyntaxError`,
  `Neo.ClientError.Statement.AccessMode`,
  `Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration`, and
  engine-specific codes such as `SQLite.Error.NoSuchTable`); the message is what
  a trust boundary may show — internal failures return fixed text, never a host
  path.
- `neo4j-driver` will **not** connect: it speaks Bolt only. This endpoint is for
  HTTP clients, `relate pull`/`push`, and anything speaking Query API v2.

### Transactions

`POST /db/:id/query/v2/tx` opens one; `POST …/tx/:tx` runs in it; `POST
…/tx/:tx/commit` commits; `DELETE …/tx/:tx` rolls back. The registry lives in the
object: ids are process-local (`tx-1`, …), an idle transaction is swept after
60 s (`TX_IDLE_MS`) on the next tx route or the alarm, at most 32 may be open,
and `accessMode: "READ"` is enforced by the engine's plan gate. A failed
statement poisons its transaction and commit says so. Engines with
`transactions: false` answer `501`.

### Versioned documents

Every JSON response carries the header `x-durelate-version: 1`, and one document
describes the whole contract: `GET /openapi.json`, which is OpenAPI 3.1. Breaking
changes bump the version; additive fields do not.

## API

| Route | Credential | Purpose |
|---|---|---|
| `POST /tenants` | operator | Create a tenant; the key is shown once. |
| `GET /tenants` | operator | List tenants. |
| `DELETE /tenants/:id` | operator | Delete a tenant (`?force` with databases). |
| `POST /graphs` | tenant | Create a database. `{name?, engine?: "relate" \| "pglite" \| "sqlite" \| "duckdb"}` → `{id, name, engine, token}`. |
| `GET /graphs` | tenant | This tenant's databases (operator: all). |
| `GET /graphs/:id` | owner, data | Size, readiness, engine, token and transaction counts. |
| `PATCH /graphs/:id` | owner | Rename. Nothing in storage moves. |
| `DELETE /graphs/:id` | owner | Archive a `pre-delete` image, then destroy. |
| `POST /graphs/:id/wipe` | owner | Archive, then drop the engine's tables. Identity and tokens survive. |
| `POST /graphs/:id/query` | owner, data | One statement → wire envelope. |
| `POST /graphs/:id/script` | owner, data | Many statements → array of envelopes. |
| `GET /graphs/:id/schema` | owner, data | Schema document (`?counts=true`). |
| `GET /graphs/:id/audit` | owner | Query ring (`?since=`, `?limit=`). |
| `GET /graphs/:id/events` | owner | Control-plane events from D1. |
| `POST /graphs/:id/checkpoint` | owner | Fold the write-ahead log now. |
| `POST /graphs/:id/export` | owner | Snapshot to D1 + R2 → record. |
| `POST /graphs/:id/import` | owner | `{snapshotId}` → restore, archiving the pre-image (`501` for `pglite`). |
| `POST /graphs/:id/attach` | owner | `{peer, token, as?, writable?}` → mount a peer's snapshot beside this one (`duckdb` only). |
| `GET /graphs/:id/attach` | owner | Mounted peers. |
| `DELETE /graphs/:id/attach/:name` | owner | Unmount. |
| `POST /graphs/:id/attach/:name/flush` | owner | Write a mount back to its owner, with a compare-and-swap. |
| `POST /graphs/:id/federate` | owner | `{peer, engine, token, as?, maxRows?}` → link a live peer. |
| `GET /graphs/:id/federate` | owner | Linked peers. |
| `DELETE /graphs/:id/federate/:name` | owner | Unlink. |
| `POST /graphs/:id/federate/:name/apply` | owner | `{statement, rows}` → apply a statement once per row on the peer. |
| `GET /graphs/:id/snapshots` | owner | Snapshot history. |
| `GET /graphs/:id/snapshots/:sid` | owner | Download an image (`x-durelate-sha256`). |
| `DELETE /graphs/:id/snapshots/:sid` | owner | Purge a snapshot. |
| `POST /graphs/:id/tokens` | owner | Mint a data token. |
| `GET /graphs/:id/tokens` | owner | List data tokens (never secrets). |
| `DELETE /graphs/:id/tokens/:tid` | owner | Revoke a data token. |
| `POST /graphs/:id/prune` | operator | Drop an inert registry row. |
| `POST /graphs/adopt` | operator | Re-register a live object. |
| `POST /db/:id/query/v2` | owner, data | Query API v2 statement, in the database's dialect. |
| `POST /db/:id/query/v2/tx…` | owner, data | Managed transactions (engines with `transactions: true`). |
| `GET /`, `/service`, `/openapi.json` | none | Discovery, route map, contract. |

## Schema documents

`GET /graphs/:id/schema` answers what a database *is*, as a versioned document,
in one of two shapes chosen by the engine.

**`shape: "graph"`** (`relate`) is built from Cypher's own surface — `SHOW
CURRENT GRAPH TYPE`, `SHOW CONSTRAINTS`, `SHOW INDEXES`, `db.labels()`,
`db.relationshipTypes()`, `db.propertyKeys()`, `db.ontology.get()` — and
publishes **element types**:

```json
{
  "version": "9c1f…",
  "graph": "g_01M8…",
  "shape": "graph",
  "graph_type": { "specification": "{ (:`Person` => :`Resident` {`name` :: STRING NOT NULL}), … }", "parsed": true },
  "element_types": {
    "nodes": [
      { "id": "nt:Person", "kind": "node", "identifying_label": "Person",
        "labels": ["Person", "Resident"],
        "properties": [{ "key": "name", "type": "STRING", "required": true }],
        "declared": true }
    ],
    "relationships": [
      { "id": "rt:FOLLOWS", "kind": "relationship", "type": "FOLLOWS",
        "source": ["nt:Person"], "target": ["nt:Person"],
        "properties": [{ "key": "since", "type": "INTEGER", "required": false }],
        "declared": true }
    ]
  },
  "labels": ["Person", "Resident"],
  "relationship_types": ["FOLLOWS"],
  "property_keys": ["name", "since"],
  "constraints": [], "indexes": [], "ontology": null
}
```

**`shape: "relational"`** (`pglite` from `information_schema`, `sqlite` from
`sqlite_master`) publishes tables, columns, indexes and keys.

Three rules hold for both:

1. **The unit is the element type.** A grant on a bare label is ambiguous — a
   node with `:Person` may also carry `:Resident` — so an element type carries
   its implied labels and, for relationships, its endpoints. This is Cypher's own
   model, which is why an ACL can be built against it without a second schema.
2. **Types are declared or absent.** A property is `ANY` unless the graph type or
   a `*_PROPERTY_TYPE` constraint says otherwise. Cypher's catalog carries no
   types, and inferring them by sampling is a scan that changes without DDL.
3. **Counts are opt-in** (`?counts=true`) because counting is a scan, and they
   never enter the version.

`x-durelate-schema-version` is the sha256 of the schema-bearing document: two
reads of an unchanged schema agree, and a new label, type, constraint, index or
ontology moves it. A database with no graph type still publishes its catalog
labels as `declared: false` element types — addressable, with nothing guessed.

## Snapshots and durability

**Folding.** A write-ahead log is folded into the snapshot, either automatically
or on demand:

```sh
curl -s -X POST "$BASE/graphs/$ID/checkpoint" -H "authorization: Bearer $TOKEN"
# {"id":"g_…","before":270745,"after":76447,"folded":194298}
```

Folding is host-driven because the wasm build has no timer thread:

- **size budget** — a write that pushes the store past 256 KB since the last fold
  folds immediately;
- **alarm backstop** — the first write after a fold arms a 60-second alarm, so a
  database written once and then left alone still folds;
- **every export**, which folds first, as does `POST /graphs/:id/checkpoint`.

A fold is not free in the currency Cloudflare bills, and the four engines do not
cost the same. A graph's bytes live in rows — 128 KiB chunks for `duckdb`, 8 KiB
pages for `pglite` and for the `relate` shim — and only `duckdb` rewrites all of
them: `#persist` deletes the file's chunks and re-inserts them on every fold, and
a delete counts as a row written. So a writing statement on a `duckdb` graph
costs about `2 × size / 128 KiB` rows. `pglite` and `relate` write only the pages
and chunks they touch; `sqlite` writes no image at all, because its rows *are*
the storage.

On the Workers **Free** plan the budget is **100 000 rows written per day**,
reset at **00:00 UTC**, so the four-engine example — five graphs of a few KB — is
a few hundred rows, and a day holds hundreds of runs. What it is not is a budget
for a large `duckdb` graph: 50 MB is 400 chunks, so 800 rows per writing
statement. An idle stack spends nothing, because the alarm re-arms only while
there is unfolded work; an over-budget one fails every write with `Exceeded
allowed rows written in Durable Objects free tier` until the reset.

For `relate`, a freed slot keeps its bytes (the VFS pushes the id onto a freelist
and never truncates), so folding is a checkpoint plus a reclaim that reads the
catalog and truncates the slots it no longer names. Exports use the live-slot
set, so an image is the database, not the database plus its history — the social
example exports as ~5 files / 77 KB instead of 65 files / 350 KB.

**Export and import.** `POST /graphs/:id/export` writes an image to D1, mirrors it
in R2 and returns a record. `GET /graphs/:id/snapshots/:sid` downloads that image,
with `x-durelate-sha256` and `x-durelate-format` describing it.
`POST /graphs/:id/import` takes a `{snapshotId}` and restores it. Restoration
happens in place for `relate` and `sqlite`; `pglite` answers `501`, because its
wasm memory cannot host a second instance beside the running one.

**Archives before destruction.** `DELETE /graphs/:id` writes a `pre-delete`
image; `POST …/import` writes a `pre-import` image of what it replaces. Both are
addressable by id afterwards and purgeable with `DELETE …/snapshots/:sid`; they
expire after 30 days, swept on the next write.

**Restores are atomic with respect to use.** Every engine-touching request runs
on one queue inside the object, so a restore cannot land between an open's
`await` and its assignment. Import closes every transaction, drops the engine,
replaces the tables, and the next query reopens.

## Limits

- **Capabilities differ by engine, and the wire says so.** `pglite` cannot
  restore in place and `sqlite` has no managed transactions; both answer `501`
  with the reason rather than pretending. `sqlite`'s read-only enforcement is a
  keyword classification, so a column named `delete` is refused. SQL engines take
  positional parameters; Cypher's are named. `/info` and discovery publish the
  engine and dialect, so a consumer branches once.
- **The statement budget cannot fire in production.** The wasm build has no timer
  thread, so the budget is enforced inline at the engine's cancellation points
  against a host clock (`performance.now()`, patch 0002). Locally that works: a
  1 ms budget cancels a million-row `UNWIND` in 48 ms. **On Cloudflare a Worker
  freezes time for the duration of a request**, so neither `performance.now()`
  nor `Date.now()` advances inside a CPU-bound statement — the same query with a
  1 ms budget runs to completion (1.9 s live). The real bound there is the
  platform's CPU limit, which resets the isolate; the database survives, the
  request does not. PGlite has the same problem from the other side: its own
  `statement_timeout` also needs a clock.
- **Folding needs the host.** No timer thread means no automatic fold on a
  cadence; the object arms an alarm, and an alarm is the only clock it has.
- **One writer.** A Durable Object is single-threaded, so statements serialise
  inside a database. That is the engine's own model — and why the transaction
  registry needs no locks — but one slow statement delays the next.
- **A mount is a copy, not a lock.** Attaching a peer copies its bytes, so the
  peer is not held and can keep writing. A write-back is accepted only if the
  peer's bytes still hash to what was mounted (`409` otherwise), which makes the
  conflict visible rather than silent — but it is a compare-and-swap, not a
  transaction, and two mounts can still each do work that the other has to
  replay. Mounts live in memory: an object that restarts must mount again.
- **Peers must share an engine Worker.** An object is given the namespace that
  hosts it and nothing else, so a `duckdb` database can mount another `duckdb`
  database and no other kind. A link names the peer's engine, and the DuckDB
  Worker is bound to the other three so that it can reach them.
- **A link is read committed at statement start, and not transactional.** The
  rows are fetched before the statement runs, because an engine cannot await. A
  statement inside a managed transaction therefore reads what the peer had
  before the transaction began, and a peer's write is not rolled back with the
  local one. Two databases, two transactions; the honest description is
  federation, not distribution.
- **A link lives in memory.** An object that restarts has to be linked again, and
  the peer's credential goes with it — which is also why nothing is written down.
- **One hop.** A peer that is answering a federated call may not federate
  further. Two objects each waiting on the next is how a cycle of queues
  deadlocks, so depth is capped at one and the refusal says so.
- **A federated write costs a read of the relation.** The diff is computed by
  re-reading what was loaded, so a statement that touches a relation costs its
  row count — bounded by the cap, but a 10 000-row relation is a 10 000-row
  comparison to change one row.
- **A federated write is not a distributed transaction.** The peer applies the
  diff after the local statement has already committed, so a peer that refuses
  leaves this database changed and the peer not — the statement fails with `502`
  and says so, and the next statement re-reads the peer and resynchronises. There
  is no two-phase commit and no rollback across databases.
- **Import replaces rather than merges.** It is reversible through the
  `pre-import` image, not incremental.
- **Storage is reported, not enforced.** A write cannot be refused mid-statement
  without a transaction to unwind, so `GET /graphs/:id` reports bytes and the
  caller alerts on them.
- **The registry is best-effort.** A row can drift from its object (a create that
  dies between the claim and the flip leaves a `pending` row). It is visible and
  prunable; authorization never depends on it.
- **The schema is a document, not a policy engine.** It publishes element types,
  constraints, indexes and the ontology so an ACL can be built against them. This
  version enforces mode and caps, not per-label grants.
- **There is no Bolt and no `.rl` bundles.** The data plane is HTTP. Snapshots
  are durelate's own formats, and `relate pull`/`push` reach a database through
  Query API v2 rather than through a bundle.
- **`SHOW CURRENT GRAPH TYPE` must be parseable.** An unreadable form never fails
  the route — the document says `parsed: false` and carries the specification
  verbatim — but element types are then absent until the parser learns the form.

## Operations

**Audit.** Every statement leaves an entry in the database's ring, which keeps the
last 1 000. An entry records when the statement ran, who ran it, the mode it ran
under, its first 256 characters, a hash of the statement and its parameters, and
how many rows came back and how long it took. Parameter **values** are never
stored. The
hash is stable across key order, so the same call is correlatable without keeping
its content. `GET /graphs/:id/audit?since=<seq>` pages it; control-plane events
(created, renamed, exported, imported, deleted, checkpointed, token minted or
revoked) go to D1 and are readable at `GET /graphs/:id/events`.

**CI.** `.github/workflows/ci.yml` runs typecheck, the wasm/patch contract gate
and all three test layers on every push and pull request, then deploys `main`. A
pull request deploys a preview stage and destroys it when the PR closes, if the
Cloudflare secrets are present.

**Teardown.** `alchemy destroy` issues its deletes in a burst, and one `429`
fails the run and skips the rest, so a stack can be torn down one request at a
time:

```sh
python3 scripts/teardown.py                       # dry run
python3 scripts/teardown.py --apply --gap 8       # worker → bucket objects → bucket → D1
```

Every step is idempotent (a `404` is done), so a throttled run can be re-run.

## Development

```sh
pnpm install
pnpm dev            # wrangler dev on 127.0.0.1:8787, all engines in one script
pnpm typecheck      # tsc + the shim/patch contract gate (pnpm wasm:verify)
pnpm test           # all three layers
```

| Command | Where | Proves |
|---|---|---|
| `pnpm test:unit` | bun | the pure parts: graph-type parser, ids/tokens, caps, v2 translation, audit hashing, schema document, SigV4 |
| `pnpm test:workerd` | workerd, in-process | the real object: shim, catalog, image round-trip, schema derivation, tokens, transactions, timeout, audit — real DO SQLite and real wasm |
| `pnpm test:blackbox` | against a URL | the wire: mint → query → schema → caps → tx → export/import → delete, as a client sees it, for every engine |

`pnpm test:blackbox` needs a running stack (`pnpm dev`, or `DURELATE_URL`). The
statement-timeout case lives in the workerd layer only: it is the one behaviour
that differs between a local runtime and a deployed Worker (see [Limits](#limits)).

**Rebuilding the graph engine.** `relate/` is not part of this repo. Clone it at
the commit pinned in `src/relate-wasm/MANIFEST.json`, apply the four patches, and
build:

```sh
git clone git@github.com:relatedb/relate.git
cd relate && git checkout 78e218e2   # see MANIFEST.json → relateCommit
for patch in ../patches/0*.patch; do git apply "$patch"; done
bash scripts/build-wasm.sh --mode release
cd .. && pnpm wasm:sync
```

`pnpm wasm:verify` fails the build when a rebuilt bundle drifts from the shim
contract (changed exports, a new handle method, a renamed slot file), when a
patch is missing from the checkout, or when the vendored bundle predates a patch.
The contract itself is [docs/OPFS-SHIM.md](docs/OPFS-SHIM.md).

**DuckDB.** `scripts/duckdb-build.sh` builds DuckDB's wasm module from source
(v1.33.0, `relsize`/`mvp`, 26.5 MB raw / 6.28 MB gzipped) and vendors it under
`src/duckdb-wasm/`, which also carries an in-thread binding, SigV4 signing and
range reads. The script patches the generated glue twice after building: once to
turn the CommonJS tail into an export, and once to pin `ENVIRONMENT_IS_NODE` to
`false`, because a Worker that the bundler has given `nodejs_compat` otherwise
takes Emscripten's Node path and reads `__dirname`, which does not exist there.
`node scripts/quack-live.mjs` proves two deployed databases reading and writing
each other.

`docs/QUACK.md` is the plan for DuckDB's own client/server protocol, `quack`,
which would make a remote table writable through a storage extension rather than
by diffing it afterwards. It compiles into the module client-only and does not
load yet; that document says what is left and what would make it stop being worth
doing.

## Design notes

Why the system is shaped the way it is. Each of these is a constraint that
removed options rather than a preference.

**A Durable Object per database.** Relate keeps one graph per store. It is
single-threaded and single-user, and its storage layer is a *synchronous* VFS. A
Durable Object is the only Cloudflare primitive that offers all three: one
execution context, synchronous SQLite, and state that outlives the isolate.
Databases are then unbounded in number, because naming an object is creating one,
and nothing has to be provisioned.

**The graph engine is upstream plus four patches.** The wasm bundle opens its
durable store with `RelateDb.open("opfs://<id>")`, which touches four browser
calls and six synchronous methods. `src/opfs-shim.ts` implements exactly those,
so catalog, slot pool, freelist and VFS semantics stay upstream-owned.

| Patch | What it adds | Why the host needs it |
|---|---|---|
| 0001 | `checkpoint()` | no background checkpoint thread on wasm |
| 0002 | statement deadline on wasm | no timer thread: the budget is polled at cancellation points |
| 0003 | `errorCode` / `gqlStatus` / `stage` / `retryable` in the envelope | the engine already classifies its errors; the wire should carry it |
| 0004 | `begin` / `run` / `commit` / `rollback`, access mode, per-transaction budget | Query API v2's managed transactions |

**PGlite needed three things, none of them storage.** Emscripten's runtime code
generation is precompiled (`scripts/pglite-callbacks.mjs`), because Workers forbid
`new WebAssembly.Module` and PGlite's `addFunction` uses exactly that. `initdb`
runs at build time (`scripts/pglite-seed.mjs`), because a Worker has no processes
to exec. And the vendored build asks for 64 MiB rather than 128 MiB, because
128 MB is the whole object. The filesystem is 8 KiB pages because Postgres writes WAL in 8 KiB
records and fsyncs constantly. Two details cost real time and are worth knowing:
a filesystem error must carry a numeric `code` (a string leaves an unrecognised
errno and a missing WAL segment becomes fatal), and the root inode is the mount
point, so `clear()` must recreate `/`.

**The engine contract is asynchronous, and a declared capability set.** An engine
may suspend mid-statement — PGlite's filesystem callbacks are promises — and the
object's one queue guarantees no interleaving. Everything an engine cannot do is
declared (`transactions`, `restore`) so the host answers `501` with a reason
instead of quietly degrading. `docs/ENGINES.md` is the full contract.

**A re-export is a runtime import.** `src/engines/index.ts` must not
`export * from "./pglite.ts"`: doing so pulls every engine's wasm into every
Worker's bundle while the code still looks modular, and it silently defeated the
per-engine split once already.

**Ids are identity; names are labels.** The id is the Durable Object name, the
store name and the URL segment. The name is a D1 column. Renaming cannot move a
byte of storage, and authorization never depends on the registry.

**Snapshots are the storage, not a copy of it.** The graph store *is* two SQLite
tables, so an image is those rows serialized: export is a read, import is a
write, and the round trip is byte-exact because it is the same representation the
engine already reads. D1 holds the chunks; R2 holds a mirror, so an evicted D1
database still leaves the archive recoverable.
