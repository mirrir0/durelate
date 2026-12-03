/**
 * A graph attached to another graph over quack, through the real wire.
 *
 * Everything here is public: two claimed graphs, the Worker's routing, two
 * Durable Objects, and quack's own protocol between them. The one substitution
 * is `fetch` — the wasm module's transport is pointed at the Worker under test
 * instead of the internet, because there is no hostname in workerd that resolves
 * to it. Everything above that substitution is real, including the header that
 * names the graph and the token the server checks inside the protocol.
 *
 * What this proves and a mount cannot: the statement writes to the other object
 * while it runs, and a rollback reaches it.
 */

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

const OPERATOR = "local-operator-token";

const jsonRequest = (method: string, body?: unknown, token?: string): RequestInit => ({
  method,
  headers: {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

interface Graph {
  id: string;
  token: string;
  name: string | null;
  engine?: string;
}

let tenantKey = "";
let warehouse: Graph;
let analyst: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`https://durelate.test${path}`, init);

const sql = async (graph: Graph, statement: string): Promise<unknown[][]> => {
  const response = await call(
    `/db/${graph.id}/query/v2`,
    jsonRequest("POST", { statement }, graph.token),
  );
  const body = (await response.json()) as { data?: { values: unknown[][] }; error?: unknown };
  if (!response.ok) throw new Error(JSON.stringify(body.error ?? body));
  return body.data?.values ?? [];
};

const createGraph = async (name: string): Promise<Graph> => {
  const minted = await call("/graphs", jsonRequest("POST", { name, engine: "duckdb" }, tenantKey));
  expect(minted.status).toBe(201);
  return (await minted.json()) as Graph;
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "peers" }, OPERATOR));
  tenantKey = ((await created.json()) as { key: string }).key;

  warehouse = await createGraph("warehouse");
  analyst = await createGraph("analyst");

  await sql(warehouse, "CREATE TABLE shipment (id INTEGER, port VARCHAR)");
  await sql(warehouse, "INSERT INTO shipment VALUES (1, 'Rotterdam'), (2, 'Porto')");
});

/**
 * Give the analyst object a transport that reaches the warehouse object.
 *
 * The wasm module's `fetch` lives in the object's isolate, where there is no
 * hostname that resolves to another object — so the test installs one there.
 * Everything above it is production: the header that names the graph, the token
 * the server checks inside the protocol, and the protocol itself.
 */
const installTransport = async (id: string): Promise<void> => {
  const ns = (env as unknown as { GRAPH: DurableObjectNamespace }).GRAPH;
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (instance) => {
    const self = instance as unknown as { env: { GRAPH: DurableObjectNamespace } };
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname !== "/quack") return original(input as never, init);
      const graphId = new Headers(init?.headers).get("x-durelate-graph") ?? "";
      const graphs = self.env.GRAPH;
      return graphs.get(graphs.idFromName(graphId)).fetch("https://graph.internal/quack", {
        method: "POST",
        headers: { "content-type": "application/vnd.duckdb" },
        body: init?.body as BodyInit,
      });
    }) as typeof fetch;
  });
};

const withLocalTransport = async <T>(run: () => Promise<T>): Promise<T> => {
  await installTransport(analyst.id);
  return await run();
};

// The attachment outlives one test, so the transport is installed once the
// analyst object exists rather than per assertion.

describe("quack peers", () => {
  it("hands out its own token to the owner only", async () => {
    const mine = await call(`/graphs/${warehouse.id}/quack/token`, {
      headers: { authorization: `Bearer ${warehouse.token}` },
    });
    expect(mine.status).toBe(200);
    const { token } = (await mine.json()) as { token: string };
    expect(token).toMatch(/^[0-9a-f]{48}$/);

    const anonymous = await call(`/graphs/${warehouse.id}/quack/token`);
    expect(anonymous.status).toBe(401);
  });

  it("carries the protocol through the Worker route", { timeout: 60_000 }, async () => {
    // Undecodable bytes still get an answer: the extension turns a decode failure
    // into an ErrorResponse, so a non-empty body proves the whole path — the
    // route, the header that names the graph, the object, and the server.
    const response = await call("/quack", {
      method: "POST",
      headers: { "content-type": "application/vnd.duckdb", "x-durelate-graph": warehouse.id },
      body: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.duckdb");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("attaches a peer and reads it", { timeout: 120_000 }, async () => {
    const { token } = (await (
      await call(`/graphs/${warehouse.id}/quack/token`, {
        headers: { authorization: `Bearer ${warehouse.token}` },
      })
    ).json()) as { token: string };

    await installTransport(analyst.id);

    const attached = await call(
      `/graphs/${analyst.id}/peer`,
      jsonRequest(
        "POST",
        {
          alias: "warehouse",
          url: "quack:durelate.test:443",
          token,
          headers: { "X-Durelate-Graph": warehouse.id },
        },
        analyst.token,
      ),
    );
    expect(attached.status).toBe(200);

    const rows = await sql(analyst, "SELECT id, port FROM warehouse.shipment ORDER BY id");
    expect(rows).toEqual([
      [1, "Rotterdam"],
      [2, "Porto"],
    ]);
  });

  it("writes through to the owner", { timeout: 120_000 }, async () => {
    await withLocalTransport(() => sql(analyst, "INSERT INTO warehouse.shipment VALUES (3, 'Algeciras')"));
    expect(await sql(warehouse, "SELECT id, port FROM shipment ORDER BY id")).toEqual([
      [1, "Rotterdam"],
      [2, "Porto"],
      [3, "Algeciras"],
    ]);
  });

  it("rolls back on the owner", { timeout: 120_000 }, async () => {
    await withLocalTransport(async () => {
      await sql(analyst, "BEGIN");
      await sql(analyst, "INSERT INTO warehouse.shipment VALUES (4, 'Gdansk')");
      await sql(analyst, "ROLLBACK");
    });
    expect(await sql(warehouse, "SELECT id, port FROM shipment ORDER BY id")).toEqual([
      [1, "Rotterdam"],
      [2, "Porto"],
      [3, "Algeciras"],
    ]);
  });

  it("lists and drops the peer", async () => {
    const listed = await call(`/graphs/${analyst.id}/peer`, {
      headers: { authorization: `Bearer ${analyst.token}` },
    });
    const body = (await listed.json()) as { peers: { alias: string }[] };
    expect(body.peers.map((peer) => peer.alias)).toContain("warehouse");

    const dropped = await call(`/graphs/${analyst.id}/peer/warehouse`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${analyst.token}` },
    });
    expect(dropped.status).toBe(200);
  });
});
