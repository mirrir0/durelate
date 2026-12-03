/**
 * Quack: one DuckDB database writing through another, in a Worker.
 *
 * Quack is a storage extension, so `INSERT INTO remote.t` is a synchronous write
 * that travels to the owner during the statement. That is the capability
 * durelate's own federation cannot provide: it reads a peer before a statement
 * and applies the difference afterwards, so a write cannot happen *during* one,
 * and no transaction can span two databases.
 *
 * Two pieces make it work here. The server runs inside the object with its
 * listener removed — `HandleMessage` is the whole protocol, and a request in /
 * response out seam carries it. The client needs synchronous HTTP, which a Worker
 * cannot do, so the transport suspends the wasm stack on `fetch` through JSPI.
 *
 * The transport itself is proved separately in `http-jspi.test.ts` against a real
 * host. Here the fetch is routed to a second DuckDB instance, so what is under
 * test is the protocol and the seam rather than the network.
 */

import { describe, expect, it } from "vitest";
import { tableFromIPC } from "apache-arrow";
import { DuckDB } from "../../src/duckdb-wasm/bindings.ts";

const TOKEN = "super_secret";

const rows = (ipc: Uint8Array): unknown[][] => {
  if (ipc.byteLength === 0) return [];
  const table = tableFromIPC(ipc);
  const names = table.schema.fields.map((f) => f.name);
  return [...table].map((row) => names.map((name) => row[name]));
};

/** A server and a client, wired together at the fetch boundary. */
const pair = async () => {
  const server = await DuckDB.create();
  server.open(":memory:");
  server.query("CREATE TABLE hello (x INTEGER, y VARCHAR)");
  server.query("INSERT INTO hello VALUES (42, 'answer'), (7, 'seven')");

  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("quack.test")) return originalFetch(input as never, init);
    requests++;
    const body = init?.body ? new Uint8Array(init.body as ArrayBuffer) : new Uint8Array(0);
    return new Response(server.quackHandle(body, "127.0.0.1", TOKEN), {
      status: 200,
      headers: { "content-type": "application/vnd.duckdb" },
    });
  }) as typeof fetch;

  const client = await DuckDB.create();
  client.open(":memory:");
  client.query(`CREATE SECRET (TYPE quack, TOKEN '${TOKEN}')`);

  const close = () => {
    globalThis.fetch = originalFetch;
    client.close();
    server.close();
  };
  return { server, client, close, requests: () => requests };
};

describe("quack", () => {
  it("attaches and reads the owner's rows", { timeout: 120_000 }, async () => {
    const { server, client, close, requests } = await pair();
    try {
      await client.queryAsync("ATTACH 'quack:quack.test:443' AS remote");
      expect(rows(await client.queryAsync("SELECT * FROM remote.hello ORDER BY x"))).toEqual([
        [7, "seven"],
        [42, "answer"],
      ]);
      // the protocol is a conversation, not one call
      expect(requests()).toBeGreaterThan(1);
    } finally {
      close();
      server.close();
    }
  });

  it("writes through to the owner during the statement", { timeout: 120_000 }, async () => {
    const { server, client, close } = await pair();
    try {
      await client.queryAsync("ATTACH 'quack:quack.test:443' AS remote");
      await client.queryAsync("INSERT INTO remote.hello VALUES (1, 'one')");
      expect(rows(server.query("SELECT * FROM hello ORDER BY x"))).toEqual([
        [1, "one"],
        [7, "seven"],
        [42, "answer"],
      ]);

      await client.queryAsync("UPDATE remote.hello SET y = 'SEVEN' WHERE x = 7");
      expect(rows(server.query("SELECT * FROM hello ORDER BY x"))).toEqual([
        [1, "one"],
        [7, "SEVEN"],
        [42, "answer"],
      ]);

      await client.queryAsync("DELETE FROM remote.hello WHERE x = 1");
      expect(rows(server.query("SELECT * FROM hello ORDER BY x"))).toEqual([
        [7, "SEVEN"],
        [42, "answer"],
      ]);
    } finally {
      close();
    }
  });

  it("rolls a write back on the owner", { timeout: 120_000 }, async () => {
    const { server, client, close } = await pair();
    try {
      await client.queryAsync("ATTACH 'quack:quack.test:443' AS remote");
      await client.queryAsync("BEGIN");
      await client.queryAsync("INSERT INTO remote.hello VALUES (99, 'rolled back')");
      await client.queryAsync("ROLLBACK");
      expect(rows(server.query("SELECT * FROM hello ORDER BY x"))).toEqual([
        [7, "seven"],
        [42, "answer"],
      ]);
    } finally {
      close();
    }
  });

  it("refuses to reach a peer from the synchronous entry point", { timeout: 60_000 }, async () => {
    const { client, close } = await pair();
    try {
      expect(() => client.query("ATTACH 'quack:quack.test:443' AS remote")).toThrow(/cannot reach the network/);
    } finally {
      close();
    }
  });
});
