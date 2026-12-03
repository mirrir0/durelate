/**
 * One DuckDB object reading all four engines at once.
 *
 * The four databases are the four things durelate hosts:
 *
 *   social     relate   people and who follows whom        (federated)
 *   orders     pglite   customers and what they bought     (federated)
 *   ledger     sqlite   what they actually paid            (federated)
 *   telemetry  duckdb   how long they stayed               (quack peer)
 *
 * and `analyst` is a second DuckDB database that joins all four in one
 * statement. Three of the links are federated — the host fetches the rows a
 * statement names — and the fourth is a quack peer, which is a live catalog with
 * a transaction manager behind it. That difference is visible: the quack peer can
 * be written *during* a statement, the other three are written after it, as a
 * diff the peer applies in its own dialect.
 *
 * The point of the test is not any single engine. It is that one statement, in
 * one object, can read four stores that have four different dialects and four
 * different storage formats, and write the answer back to all of them.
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
  name: string;
  engine?: string;
}

let tenantKey = "";
let social: Graph;
let orders: Graph;
let ledger: Graph;
let telemetry: Graph;
let analyst: Graph;

const BASE = "https://durelate.test";

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`${BASE}${path}`, init);

const createGraph = async (name: string, engine: string): Promise<Graph> => {
  const minted = await call("/graphs", jsonRequest("POST", { name, engine }, tenantKey));
  expect(minted.status).toBe(201);
  return (await minted.json()) as Graph;
};

// Parameters are named for Cypher and positional for SQL, and the v2 API takes
// either, so the test does too.
const run = async (
  graph: Graph,
  statement: string,
  parameters?: Record<string, unknown> | unknown[],
): Promise<unknown[][]> => {
  const response = await call(
    `/db/${graph.id}/query/v2`,
    jsonRequest("POST", { statement, ...(parameters === undefined ? {} : { parameters }) }, graph.token),
  );
  const body = (await response.json()) as { data?: { values: unknown[][] }; errors?: unknown };
  if (!response.ok) throw new Error(`${graph.name}: ${JSON.stringify(body.errors ?? body).slice(0, 400)}`);
  return body.data?.values ?? [];
};

const federate = (graph: Graph, peer: Graph, engine: string, alias: string): Promise<Response> =>
  call(
    `/graphs/${graph.id}/federate`,
    jsonRequest("POST", { peer: peer.id, engine, token: peer.token, as: alias }, graph.token),
  );

/**
 * Point the analyst object's wasm transport at another object.
 *
 * The quack peer is reached through the object's own `fetch`, and no hostname in
 * workerd resolves to a Durable Object, so the test installs the hop. Everything
 * above it — the protocol, the token, the header that names the graph — is real.
 */
const installTransport = async (id: string): Promise<void> => {
  const ns = (env as unknown as { GRAPH: DurableObjectNamespace }).GRAPH;
  await runInDurableObject(ns.get(ns.idFromName(id)), (instance) => {
    const self = instance as unknown as { env: { GRAPH: DurableObjectNamespace } };
    const original = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url).pathname;

      // `cypher()` addresses the graph by URL, so the statement arrives at
      // `/graphs/<id>/query` — the route the Worker would serve.
      const cypher = /^\/graphs\/([^/]+)\/query$/.exec(path);
      if (cypher) {
        const graphs = self.env.GRAPH;
        return graphs.get(graphs.idFromName(cypher[1]!)).fetch("https://graph.internal/query", {
          method: "POST",
          headers: init?.headers as HeadersInit,
          body: init?.body as BodyInit,
        });
      }

      if (path !== "/quack") return original(input as never, init);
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

beforeAll(async () => {
  const minted = await call("/tenants", jsonRequest("POST", { name: "four-engines" }, OPERATOR));
  tenantKey = ((await minted.json()) as { key: string }).key;

  social = await createGraph("social", "relate");
  orders = await createGraph("orders", "pglite");
  ledger = await createGraph("ledger", "sqlite");
  telemetry = await createGraph("telemetry", "duckdb");
  analyst = await createGraph("analyst", "duckdb");

  // --- social: a graph type that declares what the analytics database writes
  await run(
    social,
    `ALTER CURRENT GRAPH TYPE SET {
       (:\`Person\` => :\`Entity\` {\`name\` :: STRING, \`email\` :: STRING, \`score\` :: FLOAT, \`tier\` :: STRING}),
       (:\`Person\` =>)-[:\`FOLLOWS\` =>]->(:\`Person\` =>)
     }`,
  );
  for (const [name, email] of [
    ["Ada Lovelace", "ada@example.com"],
    ["Grace Hopper", "grace@example.com"],
    ["Edsger Dijkstra", "edsger@example.com"],
  ]) {
    await run(social, "CREATE (:Person:Entity {name: $name, email: $email})", { name, email });
  }
  for (const [follower, followed] of [
    ["grace@example.com", "ada@example.com"],
    ["edsger@example.com", "ada@example.com"],
    ["ada@example.com", "grace@example.com"],
  ]) {
    await run(social, "MATCH (a:Person {email: $a}), (b:Person {email: $b}) CREATE (a)-[:FOLLOWS]->(b)", {
      a: follower,
      b: followed,
    });
  }

  // --- orders: Postgres, which will not take two statements in one call
  await run(
    orders,
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE)",
  );
  await run(
    orders,
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, email TEXT NOT NULL, amount NUMERIC(10,2) NOT NULL)",
  );
  await run(
    orders,
    "CREATE TABLE scores (email TEXT PRIMARY KEY, spend NUMERIC(12,2) NOT NULL DEFAULT 0, " +
      "orders INTEGER NOT NULL DEFAULT 0)",
  );
  await run(
    orders,
    "INSERT INTO customers VALUES (1, 'ada@example.com'), (2, 'grace@example.com'), (3, 'edsger@example.com')",
  );
  await run(
    orders,
    `INSERT INTO orders VALUES (1, 'ada@example.com', 120.00), (2, 'ada@example.com', 650.49),
                               (3, 'grace@example.com', 573.25), (4, 'edsger@example.com', 275.75)`,
  );

  // --- ledger: SQLite, the money that actually arrived
  await run(
    ledger,
    `CREATE TABLE payment (id INTEGER PRIMARY KEY, email TEXT NOT NULL, amount REAL NOT NULL);
     CREATE TABLE settled (email TEXT PRIMARY KEY, paid REAL NOT NULL);`,
  );
  await run(
    ledger,
    `INSERT INTO payment VALUES (1, 'ada@example.com', 700.00), (2, 'grace@example.com', 500.00),
                                (3, 'edsger@example.com', 275.75);`,
  );

  // --- telemetry: DuckDB, read over quack
  await run(
    telemetry,
    `CREATE TABLE session (email VARCHAR, seconds INTEGER);
     INSERT INTO session VALUES ('ada@example.com', 1200), ('ada@example.com', 300),
                                ('grace@example.com', 900), ('edsger@example.com', 60);
     CREATE TABLE scores (email VARCHAR PRIMARY KEY, seconds INTEGER, tier VARCHAR);`,
  );

  // --- the links: three federated, one quack peer
  for (const [graph, engine, alias] of [
    [social, "relate", "social"],
    [orders, "pglite", "orders"],
    [ledger, "sqlite", "ledger"],
  ] as const) {
    const linked = await federate(analyst, graph, engine, alias);
    expect(linked.status).toBe(200);
  }

  await installTransport(analyst.id);
  const issued = await call(`/graphs/${telemetry.id}/quack/token`, {
    headers: { authorization: `Bearer ${telemetry.token}` },
  });
  const { token } = (await issued.json()) as { token: string };
  const peer = await call(
    `/graphs/${analyst.id}/peer`,
    jsonRequest(
      "POST",
      {
        alias: "telemetry",
        url: "quack:durelate.test:443",
        token,
        headers: { "X-Durelate-Graph": telemetry.id },
      },
      analyst.token,
    ),
  );
  expect(peer.status).toBe(200);

  // The same graph, reached as a graph: the statement runs on the object that
  // owns the data instead of the rows travelling here.
  const cypherPeer = await call(
    `/graphs/${analyst.id}/peer`,
    jsonRequest(
      "POST",
      { alias: "social_graph", url: `${BASE}/graphs/${social.id}`, token: social.token },
      analyst.token,
    ),
  );
  expect(cypherPeer.status).toBe(200);
});

describe("one object, four engines", () => {
  it("reads all four in one statement", { timeout: 120_000 }, async () => {
    const rows = await run(
      analyst,
      `SELECT s.email,
              count(DISTINCT o.id) AS orders,
              sum(DISTINCT o.amount) AS spend,
              (SELECT sum(seconds) FROM telemetry.session t WHERE t.email = s.email) AS seconds
       FROM social.Person s
       LEFT JOIN orders.orders o ON o.email = s.email
       GROUP BY s.email
       ORDER BY s.email`,
    );
    expect(rows).toEqual([
      ["ada@example.com", 2, 770.49, 1500],
      ["edsger@example.com", 1, 275.75, 60],
      ["grace@example.com", 1, 573.25, 900],
    ]);
  });

  it("joins the graph's edges to the ledger's payments", { timeout: 120_000 }, async () => {
    const rows = await run(
      analyst,
      // Aggregated before the join: an edge table fans out, and a sum over the
      // fan-out counts one payment once per follower.
      `SELECT p.email, f.followers, l.paid
       FROM social.Person p
       JOIN (SELECT target, count(*) AS followers FROM social.FOLLOWS GROUP BY target) f ON f.target = p.id
       JOIN (SELECT email, sum(amount) AS paid FROM ledger.payment GROUP BY email) l ON l.email = p.email
       ORDER BY f.followers DESC, p.email`,
    );
    expect(rows).toEqual([
      ["ada@example.com", 2, 700],
      ["grace@example.com", 1, 500],
    ]);
  });

  it("asks the graph a question SQL cannot ask, and joins the answer", { timeout: 120_000 }, async () => {
    const rows = await run(
      analyst,
      `SELECT p.email, p.reached_by, o.spend
       FROM cypher('${BASE}/graphs/${social.id}', '
            MATCH (p:Person)
            OPTIONAL MATCH (p)<-[:FOLLOWS*1..2]-(f)
            RETURN p.email AS email, count(DISTINCT f) AS reached_by
            ORDER BY email') AS p
       JOIN (SELECT email, sum(amount) AS spend FROM orders.orders GROUP BY email) o USING (email)
       ORDER BY p.email`,
    );
    expect(rows).toEqual([
      ["ada@example.com", 3, 770.49],
      ["edsger@example.com", 0, 275.75],
      ["grace@example.com", 3, 573.25],
    ]);
  });

  it("writes back to all four, each in its own dialect", { timeout: 120_000 }, async () => {
    await run(
      analyst,
      `INSERT INTO orders.scores (email, spend, orders)
       SELECT email, sum(amount), count(*) FROM orders.orders GROUP BY email
       ON CONFLICT (email) DO UPDATE SET spend = excluded.spend, orders = excluded.orders`,
    );
    await run(
      analyst,
      `INSERT INTO ledger.settled (email, paid)
       SELECT email, sum(amount) FROM ledger.payment GROUP BY email
       ON CONFLICT (email) DO UPDATE SET paid = excluded.paid`,
    );
    await run(
      analyst,
      `UPDATE social.Person SET score = s.spend, tier = CASE WHEN s.spend > 600 THEN 'gold' ELSE 'silver' END
       FROM (SELECT email, sum(amount) AS spend FROM orders.orders GROUP BY email) s
       WHERE social.Person.email = s.email`,
    );
    // The quack peer takes a plain write: the statement runs there.
    await run(
      analyst,
      `INSERT INTO telemetry.scores (email, seconds, tier)
       SELECT email, sum(seconds), 'gold' FROM telemetry.session GROUP BY email
       ON CONFLICT (email) DO UPDATE SET seconds = excluded.seconds`,
    );

    // Each store now agrees, in its own terms.
    // Postgres keeps NUMERIC exact, so it answers with a string rather than a
    // double — the value the analyst wrote, not a rounded copy of it.
    expect(await run(orders, "SELECT email, spend, orders FROM scores ORDER BY email")).toEqual([
      ["ada@example.com", "770.49", 2],
      ["edsger@example.com", "275.75", 1],
      ["grace@example.com", "573.25", 1],
    ]);
    expect(await run(ledger, "SELECT email, paid FROM settled ORDER BY email")).toEqual([
      ["ada@example.com", 700],
      ["edsger@example.com", 275.75],
      ["grace@example.com", 500],
    ]);
    expect(await run(social, "MATCH (p:Person) RETURN p.email, p.tier ORDER BY p.email")).toEqual([
      ["ada@example.com", "gold"],
      ["edsger@example.com", "silver"],
      ["grace@example.com", "silver"],
    ]);
    expect(await run(telemetry, "SELECT email, seconds FROM scores ORDER BY email")).toEqual([
      ["ada@example.com", 1500],
      ["edsger@example.com", 60],
      ["grace@example.com", 900],
    ]);
  });
});
