/**
 * A DuckDB object running Cypher on a Relate object.
 *
 * `cypher(url, statement)` is a table function inside the wasm module: the
 * statement leaves this object as an HTTP request, the graph that owns the data
 * runs it, and the rows come back to be joined with everything else here. This
 * test drives that through the real wire — two claimed graphs, the Worker's
 * routing, two Durable Objects — and substitutes one thing: `fetch`, because
 * workerd has no hostname that resolves to the Worker under test. Everything
 * above the substitution is production, including the secret the host installs
 * and the token the graph checks.
 *
 * What it proves that federation cannot: the write is the graph's own, applied
 * by the graph's engine, so there is no diff to re-read and no second writer.
 */

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

const OPERATOR = "local-operator-token";
const BASE = "https://durelate.test";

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
  url?: string;
}

let tenantKey = "";
let social: Graph;
let analyst: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`${BASE}${path}`, init);

/** One statement through the v2 API. Returns the rows as arrays. */
const sql = async (graph: Graph, statement: string): Promise<unknown[][]> => {
  const response = await call(`/db/${graph.id}/query/v2`, jsonRequest("POST", { statement }, graph.token));
  const body = (await response.json()) as {
    data?: { values?: unknown[][] };
    errors?: { message?: string }[];
  };
  if (!response.ok) throw new Error(JSON.stringify(body.errors ?? body));
  return body.data?.values ?? [];
};

/** One statement, returning the failure message instead of throwing. */
const sqlError = async (graph: Graph, statement: string): Promise<string> => {
  try {
    await sql(graph, statement);
    return "";
  } catch (error) {
    return String((error as Error)?.message ?? error);
  }
};

const createGraph = async (name: string, engine: string): Promise<Graph> => {
  const minted = await call("/graphs", jsonRequest("POST", { name, engine }, tenantKey));
  expect(minted.status).toBe(201);
  return (await minted.json()) as Graph;
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "cypher-peer" }, OPERATOR));
  tenantKey = ((await created.json()) as { key: string }).key;

  social = await createGraph("social", "relate");
  analyst = await createGraph("analyst", "duckdb");

  await sql(
    social,
    `ALTER CURRENT GRAPH TYPE SET {
       (:Person => :Entity {name :: STRING, age :: INTEGER}),
       (:Person =>)-[:FOLLOWS =>]->(:Person =>)
     }`,
  );
  await sql(social, `CREATE (:Person:Entity {name: 'Ada', age: 36})`);
  await sql(social, `CREATE (:Person:Entity {name: 'Grace', age: 45})`);

  await sql(analyst, "CREATE TABLE staff (name VARCHAR, team VARCHAR)");
  await sql(analyst, "INSERT INTO staff VALUES ('Ada', 'core'), ('Grace', 'core')");
});

/**
 * Give the analyst object a transport that reaches the social object.
 *
 * The wasm module's `fetch` lives in the object's isolate, where no hostname
 * resolves to another object — so the test installs one there. The URL the
 * extension posts to is the graph's own URL plus `/query`, which is the route
 * the Worker would serve, so the shim maps it straight onto the object.
 */
const installTransport = async (id: string): Promise<void> => {
  const ns = (env as unknown as { GRAPH: DurableObjectNamespace }).GRAPH;
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (instance) => {
    const self = instance as unknown as { env: { GRAPH: DurableObjectNamespace } };
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const match = /^\/graphs\/([^/]+)\/query$/.exec(new URL(url).pathname);
      if (!match) return original(input as never, init);
      const graphs = self.env.GRAPH;
      return graphs.get(graphs.idFromName(match[1]!)).fetch("https://graph.internal/query", {
        method: "POST",
        headers: init?.headers as HeadersInit,
        body: init?.body as BodyInit,
      });
    }) as typeof fetch;
  });
};

const peerURL = (graph: Graph): string => `${BASE}/graphs/${graph.id}`;

const cypher = (statement: string, mode?: string): string =>
  mode === undefined
    ? `SELECT * FROM cypher('${peerURL(social)}', '${statement}')`
    : `SELECT * FROM cypher('${peerURL(social)}', '${statement}', '${mode}')`;

describe("a DuckDB graph running Cypher on a Relate graph", () => {
  it("attaches a graph as a cypher peer, and lists it", async () => {
    const attached = await call(
      `/graphs/${analyst.id}/peer`,
      jsonRequest("POST", { alias: "social", url: peerURL(social), token: social.token }, analyst.token),
    );
    expect(attached.status).toBe(200);
    expect((await attached.json()) as { kind: string }).toMatchObject({ alias: "social", kind: "cypher" });

    const listed = await call(`/graphs/${analyst.id}/peer`, {
      headers: { authorization: `Bearer ${analyst.token}` },
    });
    const { peers } = (await listed.json()) as { peers: { alias: string; kind: string }[] };
    expect(peers).toEqual([{ alias: "social", kind: "cypher", url: peerURL(social) }]);

    await installTransport(analyst.id);
  });

  it("reads, joined with a table that never left this object", { timeout: 60_000 }, async () => {
    const rows = await sql(
      analyst,
      `SELECT p.name, p.age, s.team
       FROM cypher('${peerURL(social)}', 'MATCH (p:Person) RETURN p.name AS name, p.age AS age ORDER BY name') AS p
       JOIN staff s USING (name)
       ORDER BY p.age`,
    );
    expect(rows).toEqual([
      ["Ada", 36, "core"],
      ["Grace", 45, "core"],
    ]);
  });

  it("writes on the graph, so the graph has it", { timeout: 60_000 }, async () => {
    const stats = await sql(analyst, cypher(`CREATE (n:Person:Entity {name: "Linus", age: 55})`, "read_write"));
    expect(String(stats[0]?.[0])).toContain('"nodes_created":1');

    // Read it back through the graph's own API: nothing was copied here.
    const landed = await sql(social, "MATCH (p:Person {name: 'Linus'}) RETURN p.age AS age");
    expect(landed).toEqual([[55]]);
  });

  it("refuses a write without the mode, and says which mode", { timeout: 60_000 }, async () => {
    const message = await sqlError(analyst, cypher(`CREATE (n:Person:Entity {name: "Nope"})`));
    expect(message).toContain("AccessMode");
  });

  it("refuses a statement the graph rejects, with the graph's code", { timeout: 60_000 }, async () => {
    const message = await sqlError(analyst, cypher("MATCH (p:Person) RETRN p"));
    expect(message).toContain("SyntaxError");
  });

  it("stops answering once the peer is detached", { timeout: 60_000 }, async () => {
    const detached = await call(`/graphs/${analyst.id}/peer/social`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${analyst.token}` },
    });
    expect(detached.status).toBe(200);

    // The credential was the peer, so the statement is refused before any
    // request leaves the object.
    const message = await sqlError(analyst, cypher("MATCH (p:Person) RETURN p.name"));
    expect(message).toContain("needs a credential");
  });
});
