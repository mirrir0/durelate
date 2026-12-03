# Quack: a database that writes through another

How `duckdb` graphs attach each other, why it took three separate fixes to make
it work in a Worker, and what it does not do.

Written against `duckdb-quack` at `3bc63c0` — the commit DuckDB 2.0.1's own CI
pins — inside duckdb-wasm `main` @ `8963e7a`.

## What it is

Quack is DuckDB's own client/server protocol, implemented as a **storage
extension**: a catalog with a transaction manager and a physical insert behind
it. That is what makes `INSERT INTO remote.t` a synchronous write that travels to
the owner while the statement runs.

durelate's own federation cannot do that, for a reason no amount of polish
removes. A federated link reads the peer's rows before the statement and applies
a difference afterwards, so:

- a write cannot happen *during* a statement, because DuckDB runs to completion
  inside wasm and cannot await a peer;
- no transaction can span two databases.

Quack closes both gaps, and it is the only thing here that does.

## The three pieces

Each was a separate blocker. Only the third was expected.

### 1. A server with no listener

Quack's HTTP handler is a thin shell:

```cpp
auto response = HandleMessage(stream, req.remote_addr);
auto raw = response->RawPayload();          // already serialized
res.set_content_provider(size, "application/vnd.duckdb", …);
```

`HandleMessage` is the whole protocol, and `QuackServer`'s constructor binds
nothing — binding lives in the `HttpQuackServer` subclass, which a Worker cannot
have. So the listener is dropped, and the host carries the bytes:

```
peer DO (client, wasm)  --POST /quack-->  Worker  -->  target DO
target DO: HandleMessage(bytes, peer) -> bytes  --200-->  back
```

That is `quack_web.cpp` in the extension and `duckdb_web_quack_*` in the module.
Nothing above the extension parses the protocol.

### 2. A server that runs single-threaded

Quack drives each statement on a worker thread and streams batches from a
byte-bounded buffer, so the handler can answer before the query finishes. A
Worker has no threads.

The statement now runs inline, after the statement lock is released, against an
**unbounded** buffer (`QuackClaimBuffer` treats capacity 0 as no limit). The
statement completes instead of blocking on a consumer that cannot exist, and
streaming still works — the batches are already there when `FETCH` asks for them.

Two smaller uses of threads had to go the same way: cache teardown and storage
teardown, both of which existed only to avoid joining a listener.

The HMAC key is a separate problem. DuckDB derives it from the database's
encryption util; wasm has no entropy source, and mbedtls refuses to invent one
unless told to be unsafe. The key comes from `crypto.getRandomValues` through the
host instead — and not only the key: connection ids are generated the same way,
which is why the first round trip reached the server and then failed *inside* it.

### 3. A client that can wait

DuckDB's `HTTPUtil` is a synchronous C++ interface. duckdb-wasm satisfied it with
synchronous `XMLHttpRequest`, which a Worker does not have — so the client could
not send at all, and the failure read like a network fault.

JSPI closes it. The transport calls an import named `__asyncjs__*`, which
emscripten wraps with `WebAssembly.Suspending`; the JavaScript behind it returns
a promise, the wasm stack suspends, and it resumes when the response arrives.
From C++ the call is still an ordinary synchronous call. No Asyncify, no threads,
no size penalty.

The five duplicated `EM_ASM` blocks in `http_wasm.cc` — `Get`, `Head`, `Post`,
`Put`, `Delete`, each carrying its own copy of the response layout and drifting
apart — are now one `HostFetch` and one layout.

## Two entry points, not one

A wrapped export **always** returns a promise, even when it never suspends. That
was measured, not assumed (`test/workerd/jspi-emscripten.test.ts`). So the query
entry point is split rather than converted:

| export | may suspend | used for |
|---|---|---|
| `duckdb_web_query_run` | no | every statement that cannot reach a peer |
| `duckdb_web_query_run_async` | yes | statements that can |

Calling a suspending import from the synchronous export is a hard error *at the
call*, before any JavaScript runs, so the check lives in C++: a statement that
reaches the network through the synchronous path is refused with a message naming
the reason instead of trapping.

`DuckdbEngine` decides per statement. The test is deliberately blunt — with a
peer attached, every statement takes the asynchronous path — because a `COMMIT`
has to be able to flush a remote write and a bare `BEGIN` is what starts one.

## How a graph is addressed

Quack's client posts to a fixed path on the host it was given:

```cpp
auto request_url = uri.Http() + "/quack";   // https://host:port/quack
```

The URL carries no graph. Rather than patch that, the graph travels in a header
the client's secret adds:

```sql
CREATE SECRET (TYPE quack, TOKEN '…',
               EXTRA_HTTP_HEADERS MAP {'X-Durelate-Graph': 'g_…'})
```

So `POST /quack` is a root route, the Worker reads the header and forwards the
body untouched, and not one line of quack had to change to address one object
among many. The token is checked by the server *inside* the protocol, which is
why that route is not behind the graph's own credentials.

## Using it

```sh
# the owner's token for the object that will serve
TOKEN=$(curl -s $BASE/graphs/$WAREHOUSE/quack/token -H "authorization: Bearer $WAREHOUSE_OWNER" | jq -r .token)

# attach it from the object that will write
curl -s -X POST $BASE/graphs/$ANALYST/peer -H "authorization: Bearer $ANALYST_OWNER" \
  -d '{"alias":"warehouse","url":"quack:'"$HOST"':443","token":"'"$TOKEN"'",
       "headers":{"X-Durelate-Graph":"'"$WAREHOUSE"'"}}'
```

Then `warehouse.shipment` is a table in the analyst's statements, and a write to
it is a write to the warehouse:

```sql
INSERT INTO warehouse.shipment VALUES (3, 'Algeciras');
BEGIN;
INSERT INTO warehouse.shipment VALUES (4, 'Gdansk');
ROLLBACK;   -- nothing was added, on either side
```

## What it does not do

- **Only `duckdb`.** Every other engine answers `501` for a peer: the protocol is
  DuckDB's, and a peer is a catalog, not a relation.
- **A peer is a link, not a snapshot.** It is held in memory, and an object that
  restarts has to attach again. Nothing about it is written down, which is also
  why the peer's token never lands in storage.
- **The statement holds the object.** While one object awaits a peer, it cannot
  answer anyone else. That is the same hazard as a federated read, and the same
  mitigation: a timeout.
- **Results are buffered whole.** The server runs statements against an unbounded
  buffer, so a very large result is memory, not a stream. A bounded mode would
  need a producer that can yield, which is the thing single-threaded wasm cannot
  do.
- **No cross-database two-phase commit.** Quack's transaction manager commits on
  the owner; if the client dies between the owner's commit and its own, the two
  disagree. A `ROLLBACK` that reaches the owner is proven; a crash in that window
  is not handled.

## Where the code is

| | |
|---|---|
| `patches/quack/` | the extension: listener dropped, `HandleMessage` exposed, `quack_web.cpp`, single-threaded statement driving |
| `patches/duckdb/0012` | the 2.0 `lib/` port |
| `patches/duckdb/0014` | static-link list, archive, describe registration, the `duckdb_web_quack_*` seam |
| `patches/duckdb/0015` | quack no longer needs vcpkg; OpenSSL was only for the listener |
| `lib/src/host_bridge.js` | the suspending HTTP transport and the host CSPRNG |
| `lib/src/http_wasm.cc` | one `HostFetch` for all five verbs |
| `src/engines/duckdb.ts` | `peerAttach`, `peerDetach`, `quackHandle`, and the per-statement routing |
| `src/graph-do.ts` | `/quack`, `/quack/token`, `/peer` |
| `src/worker.ts` | the root `/quack` route that reads the graph header |

Tests: `test/workerd/quack.test.ts` (protocol, against a second instance),
`test/workerd/http-jspi.test.ts` (the transport, against a real host),
`test/workerd/peers.test.ts` (two real objects through the real wire),
`test/workerd/jspi.test.ts` and `jspi-emscripten.test.ts` (the runtime
capabilities all of this rests on).

## Reproducing the module

```bash
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only-and-server-seam.patch

# duckdb-wasm at the pinned commit with patches/duckdb applied, then:
git -C ~/src/duckdb-wasm apply patches/quack/0001-extension-config.patch
bash scripts/duckdb-build.sh --sync
```

The script finds the checkout on its own, and fails rather than quietly building a
module without quack — a module without it is a module that cannot attach a peer.
