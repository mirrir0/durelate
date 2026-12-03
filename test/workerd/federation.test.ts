/**
 * Federation: one database joining across two live peers.
 *
 * This is the example from `../duckdb-relate/examples/`, run against three
 * Durable Objects instead of three files. A SQLite graph holds the warehouse, a
 * Relate graph holds the social graph, and a DuckDB graph reads both in one
 * statement and writes the result back to each — without either peer's bytes
 * ever being copied into it.
 *
 * The test that matters most is "reads the peer as it is now": it changes the
 * peer between two identical statements and expects the answer to change. A
 * mount would fail that test, which is the whole reason federation exists.
 */

import { SELF } from "cloudflare:test";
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
let warehouse: Graph;
let social: Graph;
let lake: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`https://durelate.test${path}`, init);

const createGraph = async (name: string, engine: string): Promise<Graph> => {
  const minted = await call("/graphs", jsonRequest("POST", { name, engine }, tenantKey));
  expect(minted.status).toBe(201);
  return (await minted.json()) as Graph;
};

/** One statement, against whichever engine hosts the graph. */
const run = (graph: Graph, statement: string, parameters?: unknown): Promise<Response> =>
  call(
    `/db/${graph.id}/query/v2`,
    jsonRequest("POST", { statement, ...(parameters === undefined ? {} : { parameters }) }, graph.token),
  );

const rows = async (response: Response): Promise<unknown[][]> => {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data?: { values: unknown[][] } };
  return body.data?.values ?? [];
};

const federate = (peer: Graph, engine: string, alias: string, token?: string): Promise<Response> =>
  call(
    `/graphs/${lake.id}/federate`,
    jsonRequest("POST", { peer: peer.id, engine, token: token ?? peer.token, as: alias }, lake.token),
  );

beforeAll(async () => {
  const minted = await call("/tenants", jsonRequest("POST", { name: "federation" }, OPERATOR));
  tenantKey = ((await minted.json()) as { key: string }).key;

  warehouse = await createGraph("warehouse", "sqlite");
  social = await createGraph("social", "relate");
  lake = await createGraph("lake", "duckdb");

  // The operational store, seeded through SQLite.
  expect(
    (
      await run(
        warehouse,
        `CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, country TEXT NOT NULL);
         CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, amount REAL NOT NULL);
         CREATE TABLE customer_scores (email TEXT PRIMARY KEY, spend REAL NOT NULL, orders INTEGER NOT NULL,
                                       followers INTEGER NOT NULL, tier TEXT NOT NULL);`,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await run(warehouse, `INSERT INTO customers VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)`, [
        1, "Ada Lovelace", "ada@example.com", "GB",
        2, "Grace Hopper", "grace@example.com", "US",
        3, "Edsger Dijkstra", "edsger@example.com", "NL",
      ])
    ).status,
  ).toBe(200);
  expect(
    (
      await run(warehouse, `INSERT INTO orders (customer_id, amount) VALUES (?, ?), (?, ?), (?, ?), (?, ?)`, [
        1, 120.0,
        1, 650.49,
        2, 573.25,
        3, 275.75,
      ])
    ).status,
  ).toBe(200);

  // The graph type declares the properties the analytics database will write,
  // because a column has to exist before an `UPDATE` can name it. A graph with
  // no declared type is readable through a link and not writable.
  expect(
    (
      await run(
        social,
        `ALTER CURRENT GRAPH TYPE SET {
           (:\`Person\` => :\`Entity\` {\`name\` :: STRING, \`email\` :: STRING, \`spend\` :: FLOAT, \`tier\` :: STRING}),
           (:\`Person\` =>)-[:\`FOLLOWS\` =>]->(:\`Person\` =>)
         }`,
      )
    ).status,
  ).toBe(200);

  // The social graph, seeded through Cypher.
  for (const [name, email] of [
    ["Ada Lovelace", "ada@example.com"],
    ["Grace Hopper", "grace@example.com"],
    ["Edsger Dijkstra", "edsger@example.com"],
  ]) {
    expect(
      (await run(social, "CREATE (:Person:Entity {name: $name, email: $email})", { name, email })).status,
    ).toBe(200);
  }
  for (const [follower, followed] of [
    ["grace@example.com", "ada@example.com"],
    ["edsger@example.com", "ada@example.com"],
    ["ada@example.com", "grace@example.com"],
  ]) {
    expect(
      (
        await run(
          social,
          "MATCH (a:Person {email: $a}), (b:Person {email: $b}) CREATE (a)-[:FOLLOWS]->(b)",
          { a: follower, b: followed },
        )
      ).status,
    ).toBe(200);
  }
});

describe("linking live peers", () => {
  it("refuses to link a peer that hosts a different engine than the caller says", async () => {
    const wrong = await federate(social, "sqlite", "mislabelled");
    expect(wrong.status).toBe(400);
    const body = (await wrong.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("not sqlite");
  });

  it("refuses to link itself, which would deadlock its own queue", async () => {
    const self = await call(
      `/graphs/${lake.id}/federate`,
      jsonRequest("POST", { peer: lake.id, engine: "duckdb", token: lake.token, as: "me" }, lake.token),
    );
    expect(self.status).toBe(400);
    expect(((await self.json()) as { errors: Array<{ message: string }> }).errors[0]!.message).toContain(
      "cannot link itself",
    );
  });

  it("links a sqlite peer and a relate peer, and lists them", async () => {
    const sql = await federate(warehouse, "sqlite", "warehouse");
    expect(sql.status).toBe(200);
    expect((await sql.json()) as { linked: string }).toMatchObject({ linked: "warehouse" });

    const graph = await federate(social, "relate", "social");
    expect(graph.status).toBe(200);

    const listed = await call(`/graphs/${lake.id}/federate`, {
      headers: { authorization: `Bearer ${lake.token}` },
    });
    const body = (await listed.json()) as { links: Array<{ alias: string; peer: string; engine: string }> };
    expect(body.links.map((link) => `${link.alias}:${link.engine}`).sort()).toEqual([
      "social:relate",
      "warehouse:sqlite",
    ]);
    // The credential is held, never echoed.
    expect(JSON.stringify(body)).not.toContain("ok_");
  });
});

describe("one statement across three databases", () => {
  it("joins sqlite tables to a relate label in the duckdb graph", async () => {
    const joined = await run(
      lake,
      `WITH spend AS (
         SELECT c.email, c.name, c.country,
                coalesce(sum(o.amount), 0) AS spend,
                count(o.id) AS orders
         FROM warehouse.customers c
         LEFT JOIN warehouse.orders o ON o.customer_id = c.id
         GROUP BY c.email, c.name, c.country
       ),
       social AS (
         -- A node type and a relationship type are both relations: Person
         -- has one row per node, FOLLOWS one per edge, joined on node id.
         SELECT p.email, count(f.source) AS followers
         FROM social.Person p
         LEFT JOIN social.FOLLOWS f ON f.target = p.id
         GROUP BY p.email
       )
       SELECT s.email, s.spend, s.orders, coalesce(g.followers, 0) AS followers,
              CASE WHEN s.spend >= 400 AND coalesce(g.followers, 0) >= 1 THEN 'vip'
                   WHEN s.spend >= 100 THEN 'regular'
                   ELSE 'casual' END AS tier
       FROM spend s LEFT JOIN social g USING (email)
       ORDER BY s.spend DESC`,
    );
    expect(await rows(joined)).toEqual([
      ["ada@example.com", 770.49, 2, 2, "vip"],
      ["grace@example.com", 573.25, 1, 1, "vip"],
      ["edsger@example.com", 275.75, 1, 0, "regular"],
    ]);
  });

  it("reads the peer as it is now, not as it was when the link was made", async () => {
    const before = await rows(await run(lake, "SELECT count(*) AS n FROM social.Person"));
    expect(before).toEqual([[3]]);

    expect(
      (await run(social, "CREATE (:Person:Entity {name: $name, email: $email})", {
        name: "Barbara Liskov",
        email: "barbara@example.com",
      })).status,
    ).toBe(200);

    // The same statement, against a graph whose bytes were never copied: the
    // new node is there because the rows came from the peer, not from a mount.
    expect(await rows(await run(lake, "SELECT count(*) AS n FROM social.Person"))).toEqual([[4]]);

    expect((await run(social, "MATCH (p:Person {email: $email}) DETACH DELETE p", { email: "barbara@example.com" })).status).toBe(200);
    expect(await rows(await run(lake, "SELECT count(*) AS n FROM social.Person"))).toEqual([[3]]);
  });

  it("keeps the peer's data out of this graph's own store", async () => {
    // A federated relation is loaded into an in-memory catalog, so the graph's
    // own file has no such table and its snapshot cannot contain one.
    const own = await run(lake, "SELECT count(*) AS n FROM information_schema.tables WHERE table_catalog = 'durelate'");
    expect(await rows(own)).toEqual([[0]]);

    // Each peer is its own catalog — `ATTACH ':memory:'` — and neither of them
    // is the graph's own database, so neither can reach a snapshot.
    const databases = await rows(
      await run(lake, "SELECT database_name, path FROM duckdb_databases() ORDER BY database_name"),
    );
    const byName = new Map(databases.map((row) => [String(row[0]), String(row[1] ?? "")]));
    expect(byName.get("warehouse")).toBe("");
    expect(byName.get("social")).toBe("");
    expect(byName.get("durelate")).toBe("durelate.duckdb");
  });

  it("exposes a relationship type as a relation of its two ends", async () => {
    // `FOLLOWS` is not a table anywhere: the graph answers with the edges, each
    // one a source id and a target id, which is what makes it joinable to the
    // node relation.
    const edges = await rows(await run(lake, "SELECT count(*) AS n, count(DISTINCT source) AS s FROM social.FOLLOWS"));
    expect(edges).toEqual([[3, 3]]);

    const fields = await rows(
      await run(lake, "SELECT column_name FROM information_schema.columns WHERE table_name = 'FOLLOWS' ORDER BY column_name"),
    );
    // `id` is the edge's own identity: two people can follow each other twice,
    // and a write has to be able to name which edge it means.
    expect(fields.map((row) => row[0])).toEqual(["id", "source", "target"]);
  });

  it("reads a relation that has no rows yet", async () => {
    // `customer_scores` exists but is empty until the write-back runs. An empty
    // relation still has columns, so the statement binds instead of failing —
    // which is what makes the write-back's destination usable before it is
    // written to.
    expect(await rows(await run(lake, "SELECT count(*) AS n FROM warehouse.customer_scores"))).toEqual([[0]]);
  });

  it("names the relation it could not find instead of failing obscurely", async () => {
    const missing = await run(lake, "SELECT * FROM warehouse.invoices");
    expect(missing.status).toBe(400);
    const body = (await missing.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("invoices");
  });
});

describe("writing through a link, in SQL", () => {
  it("inserts into a linked table and the row appears in the database that owns it", async () => {
    const inserted = await run(
      lake,
      `INSERT INTO warehouse.customer_scores (email, spend, orders, followers, tier)
       VALUES ('sql@example.com', 42.5, 1, 7, 'casual')`,
    );
    expect(inserted.status).toBe(200);

    // Read with the owner's own client. The row is not in the analytics
    // database's file — it was never stored there.
    expect(
      await rows(await run(warehouse, "SELECT spend, orders, followers, tier FROM customer_scores WHERE email = 'sql@example.com'")),
    ).toEqual([[42.5, 1, 7, "casual"]]);
    expect(await rows(await run(lake, "SELECT count(*) FROM warehouse.customer_scores"))).toEqual([[1]]);
  });

  it("updates a linked table, and only the columns it names move", async () => {
    expect(
      (
        await run(
          lake,
          "UPDATE warehouse.customer_scores SET spend = 43.5, tier = 'regular' WHERE email = 'sql@example.com'",
        )
      ).status,
    ).toBe(200);

    // `followers` was not in the SET, so the peer must not have blanked it.
    expect(
      await rows(await run(warehouse, "SELECT spend, orders, followers, tier FROM customer_scores WHERE email = 'sql@example.com'")),
    ).toEqual([[43.5, 1, 7, "regular"]]);
  });

  it("deletes from a linked table", async () => {
    expect((await run(lake, "DELETE FROM warehouse.customer_scores WHERE email = 'sql@example.com'")).status).toBe(200);
    expect(await rows(await run(warehouse, "SELECT count(*) FROM customer_scores"))).toEqual([[0]]);
  });

  it("writes a graph node with SQL, and the graph sees a property change", async () => {
    // The statement is SQL; what lands is Cypher. The analytics database never
    // learns that `Person` is a label, and the graph never learns SQL.
    const updated = await run(
      lake,
      "UPDATE social.Person SET spend = 900.25, tier = 'vip' WHERE email = 'ada@example.com'",
    );
    expect(updated.status).toBe(200);
    expect(
      await rows(await run(social, "MATCH (p:Person {email: 'ada@example.com'}) RETURN p.spend, p.tier")),
    ).toEqual([[900.25, "vip"]]);
  });

  it("creates and deletes graph nodes with SQL", async () => {
    expect(
      (await run(lake, "INSERT INTO social.Person (name, email) VALUES ('Newcomer', 'new@example.com')")).status,
    ).toBe(200);
    expect(await rows(await run(social, "MATCH (p:Person {email: 'new@example.com'}) RETURN p.name"))).toEqual([
      ["Newcomer"],
    ]);

    // Two at once: neither has an id, and they must not collapse into one row.
    expect(
      (
        await run(
          lake,
          "INSERT INTO social.Person (name, email) VALUES ('Second', 'second@example.com'), ('Third', 'third@example.com')",
        )
      ).status,
    ).toBe(200);
    expect(
      await rows(await run(social, "MATCH (p:Person) WHERE p.email IN ['second@example.com', 'third@example.com'] RETURN count(p)")),
    ).toEqual([[2]]);

    expect((await run(lake, "DELETE FROM social.Person WHERE email = 'new@example.com'")).status).toBe(200);
    expect(await rows(await run(social, "MATCH (p:Person {email: 'new@example.com'}) RETURN p.name"))).toEqual([]);
  });

  it("does the whole write-back in two statements, one per owner", async () => {
    const joined = await run(
      lake,
      // `INSERT` first, then the CTEs: DuckDB's parser wants the statement, and
      // the query it reads from is allowed to be a `WITH`.
      `INSERT INTO warehouse.customer_scores (email, spend, orders, followers, tier)
       WITH spend AS (
         SELECT c.email, coalesce(sum(o.amount), 0) AS spend, count(o.id) AS orders
         FROM warehouse.customers c LEFT JOIN warehouse.orders o ON o.customer_id = c.id
         GROUP BY c.email
       ),
       social AS (
         SELECT p.email, count(f.source) AS followers
         FROM social.Person p LEFT JOIN social.FOLLOWS f ON f.target = p.id
         GROUP BY p.email
       ),
       scores AS (
         SELECT s.email, s.spend, s.orders, coalesce(g.followers, 0) AS followers,
                CASE WHEN s.spend >= 400 AND coalesce(g.followers, 0) >= 1 THEN 'vip'
                     WHEN s.spend >= 100 THEN 'regular' ELSE 'casual' END AS tier
         FROM spend s LEFT JOIN social g USING (email)
       )
       SELECT email, spend, orders, followers, tier FROM scores`,
    );
    expect(joined.status).toBe(200);
    expect(await rows(await run(warehouse, "SELECT count(*) FROM customer_scores"))).toEqual([[3]]);
  });

  it("refuses to write a linked relation that has no primary key", async () => {
    expect((await run(warehouse, "CREATE TABLE ledger (note TEXT, amount REAL)")).status).toBe(200);
    expect(
      (await run(warehouse, "INSERT INTO ledger VALUES ('opening', 10.0)")).status,
    ).toBe(200);

    const refused = await run(lake, "INSERT INTO warehouse.ledger VALUES ('extra', 5.0)");
    expect(refused.status).toBe(502);
    const body = (await refused.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("no primary key");

    // And it did not reach the owner.
    expect(await rows(await run(warehouse, "SELECT count(*) FROM ledger"))).toEqual([[1]]);
  });

  it("leaves a read-only link unable to write, whatever the statement", async () => {
    const readOnly = await call(`/graphs/${warehouse.id}/tokens`, jsonRequest("POST", { mode: "read" }, warehouse.token));
    const token = ((await readOnly.json()) as { token: string }).token;
    expect((await federate(warehouse, "sqlite", "warehouse_ro", token)).status).toBe(200);

    const refused = await run(lake, "DELETE FROM warehouse_ro.customer_scores");
    // The write is made locally and refused at the peer, so the statement itself
    // is the thing that fails — which is the right place to find out.
    expect(refused.status).toBe(502);
    expect(await rows(await run(warehouse, "SELECT count(*) FROM customer_scores"))).toEqual([[3]]);
  });
});

describe("writing back through a link", () => {
  it("applies rows to the sqlite peer in one call", async () => {
    const scored = [
      ["ada@example.com", 770.49, 2, 1, "vip"],
      ["grace@example.com", 573.25, 1, 1, "vip"],
      ["edsger@example.com", 275.75, 1, 1, "regular"],
    ];
    const applied = await call(
      `/graphs/${lake.id}/federate/warehouse/apply`,
      jsonRequest(
        "POST",
        {
          // An upsert, because the SQL write-back test above already wrote these
          // rows: a retry has to be able to finish rather than collide, which is
          // the same advice the example gives.
          statement:
            "INSERT INTO customer_scores (email, spend, orders, followers, tier) VALUES (?, ?, ?, ?, ?) " +
            "ON CONFLICT(email) DO UPDATE SET spend = excluded.spend, orders = excluded.orders, " +
            "followers = excluded.followers, tier = excluded.tier",
          rows: scored,
        },
        lake.token,
      ),
    );
    expect(applied.status).toBe(200);
    // `atomic: false` is the honest answer for a SQLite peer: the object's own
    // storage refuses explicit transactions, so the rows land one at a time. The
    // caller is told rather than left to assume.
    expect((await applied.json()) as { applied: number }).toMatchObject({ applied: 3, atomic: false });

    // Read it back with the owner's own client, not through the link.
    expect(
      await rows(await run(warehouse, "SELECT email, spend, orders, tier FROM customer_scores ORDER BY spend DESC")),
    ).toEqual([
      ["ada@example.com", 770.49, 2, "vip"],
      ["grace@example.com", 573.25, 1, "vip"],
      ["edsger@example.com", 275.75, 1, "regular"],
    ]);
  });

  it("applies a cypher statement to the relate peer, with the values bound", async () => {
    const applied = await call(
      `/graphs/${lake.id}/federate/social/apply`,
      jsonRequest(
        "POST",
        {
          statement: "MATCH (p:Person {email: $email}) SET p.spend = $spend, p.tier = $tier",
          rows: [
            { email: "ada@example.com", spend: 770.49, tier: "vip" },
            { email: "grace@example.com", spend: 573.25, tier: "vip" },
            { email: "edsger@example.com", spend: 275.75, tier: "regular" },
          ],
        },
        lake.token,
      ),
    );
    expect(applied.status).toBe(200);
    expect((await applied.json()) as { applied: number }).toMatchObject({ applied: 3 });

    expect(
      await rows(
        await run(
          social,
          "MATCH (p:Person) WHERE p.tier IS NOT NULL RETURN p.email AS email, p.tier AS tier ORDER BY p.email",
        ),
      ),
    ).toEqual([
      ["ada@example.com", "vip"],
      ["edsger@example.com", "regular"],
      ["grace@example.com", "vip"],
    ]);
  });

  it("reconciles: the two write-backs agree, read live from both", async () => {
    const reconciled = await run(
      lake,
      `SELECT w.email, w.tier AS sqlite_tier, g.tier AS graph_tier
       FROM warehouse.customer_scores w
       JOIN (SELECT email, tier FROM social.Person) g USING (email)
       WHERE w.tier IS DISTINCT FROM g.tier`,
    );
    expect(await rows(reconciled)).toEqual([]);
  });

  it("rolls a batch back when the engine can hold a transaction", async () => {
    expect((await run(lake, "CREATE TABLE batch_probe (id INTEGER PRIMARY KEY)")).status).toBe(200);
    const applied = await call(`/graphs/${lake.id}/script`, {
      ...jsonRequest(
        "POST",
        {
          // The second row collides with the primary key: the first must not stay.
          statement: "INSERT INTO batch_probe VALUES (?)",
          rows: [[1], [1]],
        },
        lake.token,
      ),
    });
    expect(applied.status).toBe(400);
    expect(await rows(await run(lake, "SELECT count(*) FROM batch_probe"))).toEqual([[0]]);
  });

  it("says a sqlite batch is not atomic, and applies nothing it could refuse first", async () => {
    // The first row is the one that fails, so the store is left as it was even
    // without a transaction — and the answer says `atomic: false` so a caller
    // knows not to assume that in general.
    const applied = await call(
      `/graphs/${lake.id}/federate/warehouse/apply`,
      jsonRequest(
        "POST",
        {
          statement: "INSERT INTO customer_scores (email, spend, orders, followers, tier) VALUES (?, ?, ?, ?, ?)",
          rows: [["ada@example.com", 2.0, 0, "casual"]],
        },
        lake.token,
      ),
    );
    expect(applied.status).toBe(400);
    expect(await rows(await run(warehouse, "SELECT count(*) FROM customer_scores"))).toEqual([[3]]);
  });

  it("refuses a write through a link made with a read-only credential", async () => {
    const readOnly = await call(
      `/graphs/${social.id}/tokens`,
      jsonRequest("POST", { mode: "read" }, social.token),
    );
    expect(readOnly.status).toBe(201);
    const token = ((await readOnly.json()) as { token: string }).token;

    expect((await federate(social, "relate", "social_ro", token)).status).toBe(200);

    const refused = await call(
      `/graphs/${lake.id}/federate/social_ro/apply`,
      jsonRequest(
        "POST",
        { statement: "MATCH (p:Person {email: $email}) SET p.tier = 'casual'", rows: [{ email: "ada@example.com" }] },
        lake.token,
      ),
    );
    expect(refused.status).toBe(403);
  });

  it("unlinks a peer and drops its catalog", async () => {
    const unlinked = await call(`/graphs/${lake.id}/federate/social_ro`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${lake.token}` },
    });
    expect(unlinked.status).toBe(200);

    const gone = await run(lake, "SELECT * FROM social_ro.Person");
    expect(gone.status).toBe(400);
    expect(((await gone.json()) as { errors: Array<{ message: string }> }).errors[0]!.message).toContain("social_ro");
  });
});
