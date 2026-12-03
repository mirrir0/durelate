# Quack, client-only, for wasm

Where this got to, and why it is a patch set rather than a feature. The plan for
finishing it is in [`docs/QUACK.md`](../../docs/QUACK.md).

## What quack is

`duckdb-quack` adds a client/server protocol to DuckDB. The client attaches a
*remote* database as a real catalog — `ATTACH 'quack:host:port' AS remote` — with
a transaction manager and a physical insert behind it, so `INSERT INTO remote.t`
is a synchronous write that travels over HTTP. That is the capability durelate's
own federation could not provide: a write that happens *during* a statement
rather than after it.

## What was done

Built into the module, statically linked, at the commit DuckDB 2.0.1's own CI
pins (`3bc63c0`), with the server half removed:

- six translation units dropped (`quack_http_server`, `quack_server`,
  `quack_ssl_key_generator`, `quack_start_stop`, `quack_active_connections`,
  `quack_clear_cache`) and their function registrations removed;
- the pinned-TLS client (`PinnedHttpsQuackClient`) guarded out on `DUCKDB_WASM`,
  which removes the OpenSSL include, the `duckdb_httplib_openssl` client and the
  fingerprint path — and with them the vcpkg requirement, because OpenSSL was
  only ever for the server's TLS listener;
- the `httpfs` check in `QuackClient::GetClient` relaxed for wasm: the HTTP
  capability there is not httpfs, it is DuckDB-Wasm's own implementation,
  registered as `httplib`, and it is what `HTTPUtil::Get` resolves to;
- the extension registered by hand in `lib/src/webdb.cc`, the way json and
  parquet are, because DuckDB's generated static loader only knows what
  `STATICALLY_LINK_EXTENSIONS` lists and that is `core_functions`.

It **compiles and links**: 26 MB module, quack among its extensions, no vcpkg, no
OpenSSL.

## Where it stops

`quack_duckdb_cpp_init` **traps** (`RuntimeError: unreachable`) when called during
database open. So the module built this way cannot be shipped — the trap happens
at startup, before any query.

The next thing to do is find out why. The likely candidates, in order:

1. `ExtensionLoader(*db->instance, "quack")` is being constructed in a state the
   extension does not expect — the generated loader constructs it differently.
2. An `D_ASSERT` compiled in, or a `throw` whose path reaches the wasm trap
   handler rather than an exception.
3. Something in the extension's `LoadInternal` that needs the server TUs that
   were cut.

That needs an interactive debug loop (`-sASSERTIONS`, a stack trace through the
wasm), not a blind patch.

## Even once it loads

The **server half cannot run in a Worker**: `quack_serve` listens on a socket.
So the shape of the feature is: quack client inside the DuckDB object, and the
quack *server protocol* implemented in the Worker in TypeScript, translating its
HTTP endpoints into statements on the engine that owns the data. The protocol is
HTTP with `EXTRA_HTTP_HEADERS` support, which is what makes that feasible.

## Reproducing

```bash
git clone https://github.com/duckdb/duckdb-quack ~/src/duckdb-quack
git -C ~/src/duckdb-quack checkout 3bc63c01f80a13d57ca02a721dd13908c1d934c1
git -C ~/src/duckdb-quack apply patches/quack/0002-client-only.patch
# duckdb-wasm tree at the pinned commit, with patches/duckdb applied, then:
git -C ~/src/duckdb-wasm apply patches/quack/0001-extension-config.patch
DUCKDB_QUACK_DIR=$HOME/src/duckdb-quack \
  OVERRIDE_GIT_DESCRIBE=v2.0.1 bash scripts/duckdb-build.sh --sync
```
