# Cypher: a database that runs statements on another

How a `duckdb` graph reaches a `relate` graph's engine, why that needed the
extension linked into the wasm module, and what it costs.

Written against `duckdb-relate` @ `57b856f` inside duckdb-wasm `main` @ `8963e7a`.

## What it is

`cypher()` is a table function. Its first argument is a graph's URL, its second
is a Cypher statement, and its answer is a table:

```sql
SELECT p.email, o.spend
FROM cypher('https://…/graphs/g_…', '
     MATCH (p:Person) OPTIONAL MATCH (p)<-[:FOLLOWS*1..2]-(f)
     RETURN p.email AS email, count(DISTINCT f) AS reachable') AS p
JOIN orders.orders o USING (email);
```

The statement leaves this object as one HTTP request. The graph that owns the
data runs it, in its own object, against its own storage, and answers with rows.

That is a different shape from a federated link, and the difference is what makes
it worth having:

| | federated link | cypher peer |
|---|---|---|
| what travels | the rows the statement names | the statement |
| what runs it | this object's engine, over loaded rows | the graph's own engine |
| a traversal | a recursive join over a row dump | `[:FOLLOWS*1..2]` |
| a write | a diff, applied after the statement | during the statement, by the graph |
| a join | inside the statement | after it, here |

## The three pieces

### 1. An extension a Worker cannot load

The `relate` extension is a native C++ loadable extension. A Worker has no
`dlopen`, so an extension that is not linked into the module is an extension that
does not exist — the same rule that governs `json`, `parquet` and `quack`.

Linking it took three edits, and the second is the one that is easy to miss:

1. `extension_config_wasm.cmake` names it (`duckdb_extension_load(relate SOURCE_DIR
   $ENV{DUCKDB_RELATE_DIR})`), which builds and installs `librelate_extension.a`.
2. `lib/cmake/duckdb.cmake` names that archive in the link. An extension archive
   joins the link because something references it; missing it is not a link
   error, it is a stub that aborts at runtime. It also has to be listed in
   `DUCKDB_STATICALLY_LINKED`, which is what the generated static loader knows.
3. `lib/src/webdb.cc` registers `duckdb_extension_relate_describe` before any
   database opens, the way it already registers `core_functions`, `nanoarrow`,
   `httplib` and `quack`.

### 2. Half an extension

`cypher()` has two transports. Opening a Relate store here needs Relate's native
C ABI — a 290 MB static library built from the submodule — and a Worker cannot
link it. The HTTP half needs nothing but a request and a JSON decoder.

So the same sources build twice. `RELATE_REMOTE_ONLY` drops `relate_ffi.cpp`,
`relate_cache.cpp` and the value walker, and CMake sets it from `EMSCRIPTEN`
rather than from a flag someone has to remember. The wire code, the decoder and
the column-type rules are one implementation; `src/relate_settle.cpp` exists so
that the type rule sits on the side of the line both builds share.

### 3. No sockets

DuckDB's `HTTPUtil` is a synchronous C++ interface. duckdb-wasm replaces it with
a client whose `Get`/`Post`/… are the host's `fetch`, reached through an
`__asyncjs__` import that suspends the wasm stack (JSPI). The extension calls
`HTTPUtil` and does not know any of this.

Two consequences the host has to honour:

- **The statement must run through the async entry point.** Suspending outside a
  `WebAssembly.promising` export is a hard error, so the engine routes any
  statement to `queryAsync` once a peer exists. `#reachesPeer` is that switch.
- **TLS belongs to the platform.** A native build needs OpenSSL and refuses
  `https://` without it; the wasm build never does, because `fetch` is the TLS
  client.

## The credential

The token must not appear in the SQL: a statement is audited and logged, and a
credential in it would be too. So `POST /peer` with a graph URL installs a DuckDB
secret instead:

```sql
CREATE SECRET "durelate_social_graph" (TYPE relate, TOKEN '…', SCOPE 'https://…/graphs/g_…');
```

`cypher()` looks the secret up by address, which is why one object can hold
several graphs and several tokens. `DELETE /peer/:alias` drops the secret, and
the next statement is refused at bind, before a byte leaves the object.

`POST /peer` is the same route quack uses. The scheme is the whole test:
`quack:` attaches a catalog, `http(s)://` hands over a statement.

## What it costs

- **The statement runs at bind.** `cypher()` has to know its columns before the
  scan, so the request happens while the query is planned. A cached plan is not a
  cached result — DuckDB re-binds per execution — but the cost is paid up front.
- **No pushdown.** The Cypher is sent whole and its rows are materialized. A
  filter in the outer query is applied here, afterwards.
- **Cypher is the boundary.** The graph can only project what the graph chose to
  return; the join happens outside it. `RETURN n` is refused on both transports
  for the same reason: an entity has no one DuckDB type.
- **No transaction spans the two.** The graph's write is the graph's own, but
  this object's statement and that write are not one transaction.
- **A peer is a link, not a snapshot.** It lives in memory; an object that
  restarts has to be told again.
- **The host's wire is JSON.** An integer beyond 2^53 arrives rounded, because
  the host parses its own numbers as doubles. That is durelate's wire, not this
  decoder.
