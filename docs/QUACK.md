# Quack: getting it to load, and to serve

A plan for the two layers that stand between "quack compiles into the module" and
"a DuckDB object can attach another DuckDB object and write through it".

Written against `duckdb-quack` at `3bc63c0` — the commit DuckDB 2.0.1's own CI
pins — and duckdb-wasm `main` @ `8963e7a`, which is what durelate builds from.

## Where we are

| | |
|---|---|
| DuckDB | 2.0.1 LTS, shipped |
| quack, client half | compiles, links, **loads** — `loaded = true`, `quack_*` functions present |
| quack, server half | builds without its listener; constructor needs an encryption util |
| quack, transport | **blocked, then unblocked**: see below |

The default build has no quack in it. The patches and the reasoning are in
`patches/quack/`.

## What was proven, and what it cost to find out

**Layer 1 is done.** Quack loads. Three separate things were wrong, and only one
of them was the guess:

1. `quack_duckdb_cpp_init` was a *stub* in the glue — the extension compiled but
   was never linked, because `STATICALLY_LINK_EXTENSIONS=core_functions`
   overrides the config-derived list. The trap was
   `abort("missing function")`, not a thrown exception, which is why catching it
   never helped.
2. `libquack_extension.a` was still absent from the final link. An extension
   archive only joins the link because something names it, and the describe
   function that registers the extension lives in that archive.
3. The describe function was never *called*. DuckDB 2.0 registers statically
   linked extensions through a generated `duckdb_extension_<name>_describe`, and
   `webdb.cc` only registered core_functions, nanoarrow and httplib by hand.

**Layer 2's server half builds.** `QuackServer` is instantiable without its
listener: `HandleMessage` is the whole protocol, and a request in / response out
seam now exists in the module (`duckdb_web_quack_*`). One gap remains: the
constructor calls `QuackRandomToken`, which asks for an encryption util and gets
null in a build without mbedtls.

**The transport is the real blocker, and it is now solved in principle.**

## Why it is worth the work

durelate's own federation reads a peer's rows before a statement and applies the
difference after it. That is honest, and it has two limits that no amount of
polish removes:

- a write cannot happen *during* a statement, because DuckDB runs to completion
  inside wasm and cannot await a peer;
- there is no transaction spanning two databases.

Quack is a **storage extension**: a catalog with a transaction manager and a
physical insert behind it. That is what makes `INSERT INTO remote.t` a
synchronous write, and it is the only way to get the second property at all.

## What quack actually is

Facts that shape everything below, all read from the source:

- It is out-of-tree, and its README calls it **pre-release and experimental**.
  That is a risk in itself, independent of wasm.
- The wire is **one route**: `POST /quack`, `content-type: application/vnd.duckdb`,
  request and response bodies are binary messages. Thirteen message types:
  connection, prepare, fetch, send-data, success, disconnect, cancel,
  acknowledgement, heartbeat, error.
- The **transport is a thin shell**. `quack_http_server.cpp`'s handler reads the
  body into a `MemoryStream` and calls
  `QuackServer::HandleMessage(MemoryStream&, const string& client_address)`.
  Everything else lives in `quack_server.cpp`, which does not know httplib.
- The **client** talks through `HTTPUtil::Get(db)`. duckdb-wasm *replaces* that
  abstraction with `http_wasm.cc`, a fetch-based client registered as the
  extension `httplib`. So the client transport is already wasm-compatible.
- The **server listener** is `HttpQuackServer`, an httplib subclass that binds a
  port and starts a listen thread. That is the half a Worker cannot have.
- OpenSSL and vcpkg are needed **only by the listener** (its TLS mode and the
  self-signed key generator).
- `quack_periodic_worker.hpp` already handles wasm:
  `#if defined(__EMSCRIPTEN__) && !defined(__EMSCRIPTEN_PTHREADS__)` skips the
  thread and leaves a TODO to drive the tick from the event loop. So the
  background-thread risk I previously flagged is not a blocker.

# Layer 1 — make it load

`quack_duckdb_cpp_init` traps during `DuckDB` construction. A statically linked
extension is not loaded until something calls its entry point, and the call we
wrote by hand is the suspect:

```cpp
duckdb::ExtensionLoader quack_loader(*db->instance, "quack");
quack_duckdb_cpp_init(quack_loader);
```

Three candidate causes, cheapest to confirm first.

## 1.1 Diagnose the trap

An exception thrown inside `LoadInternal` reaches wasm as `unreachable` when the
fast-exception path is in play, which is what the build's
`-DWEBDB_FAST_EXCEPTIONS=1` selects. So the trap may be a perfectly ordinary
error whose message we are throwing away.

Build once with `-sASSERTIONS=1 -sSTACK_OVERFLOW_CHECK=1`, and print the message
if one survives. What to look for:

- an `ExtensionLoader` construction the extension does not expect;
- a `D_ASSERT` compiled in;
- a setting or secret type that fails to register, because the server TUs that
  registered them were cut.

**Exit criteria:** the trap has a name. If it is (3), the fix is to keep the
registration without the listener, which is Layer 2's shape anyway.

## 1.2 Let DuckDB's generated loader call it

DuckDB already has code that calls extension entry points correctly:
`generated_extension_loader.cpp`, built from `STATICALLY_LINK_EXTENSIONS`.
duckdb-wasm passes `core_functions` and nothing else — which is exactly why json
and parquet are registered by hand in `lib/src/webdb.cc`.

So put quack in that list instead of hand-rolling:

```cmake
-DSTATICALLY_LINK_EXTENSIONS=core_functions\;quack
```

The only friction is CMake list escaping through `ExternalProject_Add`'s
`CMAKE_ARGS`. This also deletes the `webdb.cc` change, so the diff shrinks.

**Cost:** small. **Odds:** good. **Exit criteria:** `duckdb_extensions()` reports
`quack` with `loaded = true`, and `duckdb_functions()` shows the `quack_*`
functions.

## 1.3 Build it as a loadable side module

The path upstream designed, and the reason `wasm_build_lib.sh` has a
`DUCKDB_QUACK_DIRECTORY` variable at all.

duckdb-wasm has a real loadable-extension mechanism: `WasmExtensionProvider` in
`lib/src/extension_provider.cc` fetches an extension, verifies it, and opens it
as a wasm side module through `OpenLibrary` and `TryLoadFunction`. Our build
disables it (`DISABLE_EXTENSION_LOAD=1`, and the `loadable_extensions` library is
not linked), which is why `ATTACH 'quack:…'` said so.

A Worker cannot *compile* wasm, but it can *instantiate* a `CompiledWasm`
binding — which is how the main module already arrives. A side module needs the
main module's memory and table, which is what emscripten's side-module support
provides.

**Cost:** medium — it changes how extensions are packaged for the whole module.
**Odds:** good, and it is the path the ecosystem tests. **Exit criteria:** same
as 1.2.

## Choosing

| | cost | what it proves | if it fails |
|---|---|---|---|
| 1.1 diagnose | one build | what the trap *is* | — do this first regardless |
| 1.2 static list | small | the hand-rolled loader was wrong | try 1.3 |
| 1.3 side module | medium | upstream's path works at all | quack's client is not viable here |

Do 1.1, then 1.2, then 1.3. Stop as soon as `loaded = true`.

**Kill criterion for the whole feature:** if 1.3 fails, the client cannot run in
this runtime, and the answer is not more patching — it is Layer 3 of the earlier
discussion (extend our federation, or meet in object storage).

# Layer 2 — make it serve

This is where the plan changed after reading the code. The obvious approach —
reimplement the protocol in TypeScript — is the *worse* of the two available.

## 2.1 Preferred: keep `HandleMessage`, replace only the listener

The handler is transport-free:

```cpp
auto response = HandleMessage(stream, req.remote_addr);
auto raw = response->RawPayload();          // already serialized
res.set_content_provider(size, "application/vnd.duckdb", …);
```

`QuackServer`'s constructor takes `(ClientContext&, const QuackUri&, const string
&token)` and binds nothing. Binding happens in `HttpQuackServer`, the subclass we
exclude. So a `QuackServer` can exist in a Durable Object with no socket at all.

The shape:

```
peer DO (client, wasm)  --POST /quack, bytes-->  API Worker  --route-->  target DO
target DO: QuackServer::HandleMessage(bytes, peer) -> bytes  --200-->  back
```

What that needs:

1. **Keep `quack_server.cpp`; drop `quack_http_server.cpp` and
   `quack_ssl_key_generator.cpp`.** The current patch drops all three, which was
   right for "does it compile" and wrong for "does it serve".
2. **A C entry point in `lib/`** — `duckdb_web_quack_handle(conn, request_ptr,
   request_len, peer_ptr, peer_len)` writing the response bytes back through the
   same `WASMResponse` mechanism the rest of the C API uses. That is the only new
   code in duckdb-wasm, and it is small.
3. **A DO route**: `POST /graphs/:id/quack`, body is opaque bytes, response is
   `application/vnd.duckdb`. No parsing on our side.
4. **Auth**: the DO already has the peer's credential from the link. Quack's own
   token is a second factor and should be carried in the quack secret, not
   invented here.
5. **Session state**: one `QuackServer` per object is right — a DO is
   single-threaded and serialises, which is what a quack session wants. The
   connection id in the message header does the multiplexing within it.
6. **Transactions**: quack's transaction manager drives them, so the object's own
   managed transactions are not involved. Worth confirming early, because two
   transaction systems in one object is a hazard.

**Why this beats a TypeScript server:** the payload is DuckDB's own binary
serializer, and `DataChunkWrapper` means *data chunks* are serialized too. A
TypeScript implementation would have to reproduce DuckDB's serialization format
and its chunk encoding, and would break when either changes. Reusing
`HandleMessage` means the wire format stays DuckDB's problem.

**Cost:** medium. **Risk:** the DO's queue is held for the duration of a request,
so a long remote fetch blocks that object — the same hazard as a federated read,
and the same mitigation (a timeout).

## 2.2 The transport, which is the actual blocker

A client that cannot send is not a client. duckdb-wasm implements DuckDB's
`HTTPUtil` with **synchronous** `XMLHttpRequest`:

```js
xhr.open(UTF8ToString($3), url, false);   // false = synchronous
if (typeof XMLHttpRequest === "undefined") return 0;
```

A Worker has no `XMLHttpRequest`. It has `fetch`, which is async, and nothing to
block on — no threads, no `Atomics.wait`. So the client returns 0 and DuckDB
reports `Failed to send message`, which reads like a network fault and is
actually a missing capability. `test/workerd/jspi.test.ts` asserts both halves of
that: `XMLHttpRequest` is undefined and `fetch` is a function.

### JSPI is the way around it

JSPI (JavaScript Promise Integration) lets wasm suspend on a JS function that
returns a promise, and resume when it settles. From C++ the call is still
synchronous. There is no Asyncify instrumentation and no size penalty.

It works here, and that was measured rather than assumed:

```
Suspending: function   promising: function
result: 41   awaited: true          // sync wasm suspended on a macrotask
n: true      head: "<"              // a real fetch to github, bytes back in wasm memory
```

So quack's client can run unmodified. The three things left are mechanical:

1. **Patch `http_wasm.cc`** so its client calls an imported JS function instead
   of `EM_ASM` sync XHR, guarded so a browser keeps the XHR path. The import
   signature is the one that already exists conceptually: URL, method, headers,
   body in, response bytes and status out.
2. **Wrap it at instantiation**: `new WebAssembly.Suspending(asyncFetch)` for the
   import, `WebAssembly.promising(...)` for every export that can reach HTTP.
   Emscripten's `-sJSPI` may do this for us; if its glue does not fit, the
   instantiation in `duckdb-base.js` is already patched by this project.
3. **Make those exports async in `bindings.ts`.** This is the part that ripples:
   `duckdb_web_query_run` becomes a promise, so `db.query()` does too, and every
   call site in the duckdb engine and the tests has to await.

### What async statements cost

- **A suspended object holds its queue.** A DO that awaits a peer cannot answer
  anyone else until it resumes. That is the same hazard as a federated read, and
  the same mitigation: a timeout.
- **A suspended query is not a lock.** While one query is suspended the object
  can accept another, and DuckDB is single-threaded C++. The DO needs its own
  queue so two statements never interleave on one database.
- **Cancellation gets harder.** A suspended statement is not running, so a
  deadline cannot interrupt it; it can only be abandoned when it resumes.

## 2.3 Reimplementing the protocol in TypeScript

Not needed now that the transport has a path, and worse than 2.1 for a reason
worth recording: the payload is DuckDB's binary serializer, and `DataChunkWrapper`
means data chunks are serialized too. A TypeScript server would own that format
and break when it moves.

## 2.4 What not to do

Patch quack's server to use `HTTPUtil` instead of httplib. `HTTPUtil` is a
*client* abstraction. There is no listener in it, and no listening primitive
anywhere in a Worker. This looks like the symmetric fix and is a dead end.

# Checkpoints

- **C1 — it loads. Done.** `duckdb_extensions()` says `quack`, `loaded = true`,
  and the `quack_*` functions exist. Three link-level faults had to be fixed;
  none of them was the one the plan predicted.
- **C2 — the client reaches the wire. Done, and it failed.** The client parsed
  the URI, wanted a token, and then could not send: no `XMLHttpRequest` in a
  Worker. The checkpoint did its job — it found the real blocker before any
  server was written.
- **C2b — the transport exists. Done.** JSPI suspends synchronous wasm on an
  async `fetch`, proven in `test/workerd/jspi.test.ts` with a real network call.
- **C3 — a server answers without a listener.** The seam exists and builds.
  Blocked on an encryption util for `QuackRandomToken`; mbedtls is the fix.
- **C4 — one object attaches another.** Needs C2b's three patches plus C3.
- **C5 — a write through the remote catalog.** The finish line, and the reason
  any of this is worth doing.
- **C6 — a transaction across two objects.** `BEGIN`, write remote, `COMMIT`,
  and a `ROLLBACK` that leaves the peer untouched.

# Risks

- **It is pre-release.** The README says experimental. The protocol can change
  under us, and a TypeScript implementation would make that our problem — one
  more reason to prefer 2.1.
- **Two transaction systems.** Quack's manager and our `/tx` routes must not both
  believe they own the object. Resolve this before C5, not during it.
- **Queue-holding.** A DO holds its queue across a peer call. Every remote
  statement needs a timeout, and a slow peer must not wedge a database.
- **Streaming and cancel.** `FETCH_REQUEST`, `SEND_DATA_*` and `CANCEL_REQUEST`
  imply a chunked path. A body-in/body-out route handles the simple cases; large
  results may need the DO to stream, and the C entry point above assumes one
  buffer.
- **Memory.** A 26 MB module plus a large result buffer in one object is the
  same ceiling that shaped PGlite's design.

# Appendix: reproduction

```bash
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only.patch

# duckdb-wasm tree at the pinned commit with patches/duckdb applied
git -C ~/src/duckdb-wasm apply patches/quack/0001-extension-config.patch

DUCKDB_QUACK_DIR=$HOME/src/duckdb-quack \
OVERRIDE_GIT_DESCRIBE=v2.0.1 \
  bash scripts/duckdb-build.sh --sync
```

Current patch inventory:

| patch | what it does | state |
|---|---|---|
| `patches/quack/0001-extension-config.patch` | adds quack to the static extension config, env-guarded | works |
| `patches/quack/0002-client-only-and-server-seam.patch` | drops the listener and TLS TUs, guards the pinned-TLS client, relaxes the `httpfs` check, makes `HandleMessage` public, adds `quack_web.cpp` | works |
| `patches/duckdb/0012-duckdb-2.0-lib-port.patch` | the 2.0 `lib/` port, including the quack compile flag | works |
| `patches/duckdb/0014-quack-server-seam.patch` | static-link list, archive in the link interface, describe registration, the `duckdb_web_quack_*` exports | works |
| `patches/duckdb/0015-wasm-build-quack-optin.patch` | quack no longer requires vcpkg, since OpenSSL was only for the listener | works |

Building with quack:

```bash
DUCKDB_QUACK_DIR=$HOME/src/duckdb-quack \
  OVERRIDE_GIT_DESCRIBE=v2.0.1 bash scripts/duckdb-build.sh
```

The resulting module is not shipped: it loads quack, but the client cannot send
until the JSPI work above lands, and a module carrying an extension it cannot use
is a module that is 1 MB larger for nothing.
