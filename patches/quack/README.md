# Quack, patched for wasm

Quack is DuckDB's own client/server protocol, and the reason durelate's DuckDB
engine can write through a live link. This directory holds the changes that make
it run inside a Worker.

The design is in [`docs/QUACK.md`](../../docs/QUACK.md). What is here:

| patch | what it does |
|---|---|
| `0001-extension-config.patch` | adds quack to duckdb-wasm's static extension config, guarded by `DUCKDB_QUACK_DIR` |
| `0002-client-only-and-server-seam.patch` | everything in the extension itself |

`0002` is not "client only" any more, but it started that way, and the shape of
the change is still a subtraction:

- the **listener** goes: `quack_http_server.cpp`, `quack_ssl_key_generator.cpp`,
  and the TLS half of the client, which takes OpenSSL and with it the vcpkg
  requirement;
- `HandleMessage` becomes public, because it is the whole protocol and the host
  wants to call it with bytes rather than a socket;
- `quack_web.cpp` is added: create a server without a listener, hand it one
  request, take back one response;
- statements run **inline** instead of on a worker thread, against an unbounded
  result buffer, because a Worker has no threads and the producer would otherwise
  block on a consumer that cannot exist;
- random bytes come from the **host's CSPRNG**, because wasm has no entropy source
  and mbedtls refuses to pretend it has one.

Two things it does not fix, and they are DuckDB's rather than quack's: there is
no cross-database two-phase commit, and a very large result is buffered whole.
