#!/usr/bin/env node
/**
 * Five databases, four engines, one statement.
 *
 *   social      relate    people and who follows whom        — a graph
 *   orders      pglite    customers and what they bought     — Postgres 18
 *   ledger      sqlite    what they actually paid            — the object's own SQLite
 *   telemetry   duckdb    how long they stayed               — another analytics database
 *   analyst     duckdb    reads all four, writes back to all four
 *
 * The analyst reaches three of them through **federated links** — the host asks
 * the peer for the rows a statement names, and the peer answers from its own
 * store at that moment — and the fourth through a **quack peer**, which is the
 * other database's own catalog with a transaction manager behind it.
 *
 * The difference is not cosmetic. A federated write is a diff the peer applies
 * after the statement, in the peer's own dialect: SQL for the relational ones,
 * Cypher for the graph. A quack write happens *during* the statement, because
 * the catalog being written is the peer's.
 *
 *   node examples/four-engines/run.mjs                          # the deployed stack
 *   node examples/four-engines/run.mjs --url http://127.0.0.1:8787
 *
 * Needs `DURELATE_ADMIN_TOKEN` in the environment, or in `.env.local`.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Durelate } from "../federation/client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const envLocal = () => {
  try {
    const text = readFileSync(join(HERE, "..", "..", ".env.local"), "utf8");
    const found = {};
    for (const line of text.split("\n")) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (match) found[match[1]] = match[2];
    }
    return found;
  } catch {
    return {};
  }
};

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};

const BASE = flag(
  "url",
  process.env.DURELATE_BASE ?? "https://durelate-api-live-orchid-23bdkmfyy6dkvs4s.mirri.workers.dev",
).replace(/\/+$/, "");
const ADMIN = process.env.DURELATE_ADMIN_TOKEN ?? envLocal().DURELATE_ADMIN_TOKEN;
if (!ADMIN) {
  console.error("DURELATE_ADMIN_TOKEN is required (environment or .env.local)");
  process.exit(1);
}

const rule = (title) => {
  process.stdout.write(`\n\u001b[1m${title}\u001b[0m\n${"─".repeat(title.length)}\n`);
};

const table = (headers, rows) => {
  const widths = headers.map((header, index) =>
    Math.max(String(header).length, ...rows.map((row) => String(row[index] ?? "").length)),
  );
  const line = (cells) => `  ${cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ")}`;
  process.stdout.write(`${line(headers)}\n  ${widths.map((w) => "─".repeat(w)).join("  ")}\n`);
  for (const row of rows) process.stdout.write(`${line(row)}\n`);
};

/**
 * The quack URL for a host.
 *
 * quack's client derives the scheme from the URI, and a local URI means plain
 * HTTP — which is why this works against `wrangler dev` as well as a deployment.
 */
const quackUrl = () => {
  const url = new URL(BASE);
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  const port = local ? url.port || "8787" : "443";
  return `quack:${url.hostname}:${port}`;
};

const main = async () => {
  const api = new Durelate(BASE, ADMIN);
  process.stdout.write(`durelate · ${BASE}\n`);

  rule("1. one tenant, five databases, four engines");
  const tenant = await api.mintTenant(`four-engines-${Date.now()}`);
  const social = await api.createGraph(tenant, "social", "relate");
  const orders = await api.createGraph(tenant, "orders", "pglite");
  const ledger = await api.createGraph(tenant, "ledger", "sqlite");
  const telemetry = await api.createGraph(tenant, "telemetry", "duckdb");
  const analyst = await api.createGraph(tenant, "analyst", "duckdb");
  table(
    ["alias", "engine", "id"],
    [
      ["social", "relate", social.id],
      ["orders", "pglite", orders.id],
      ["ledger", "sqlite", ledger.id],
      ["telemetry", "duckdb", telemetry.id],
      ["analyst", "duckdb", analyst.id],
    ],
  );

  rule("2. each database is seeded in its own dialect");

  // Cypher, through a graph type that declares what the analyst will write.
  await api.query(
    social,
    `ALTER CURRENT GRAPH TYPE SET {
       (:\`Person\` => :\`Entity\` {\`name\` :: STRING, \`email\` :: STRING, \`score\` :: FLOAT, \`tier\` :: STRING}),
       (:\`Person\` =>)-[:\`FOLLOWS\` =>]->(:\`Person\` =>)
     }`,
  );
  const people = [
    ["Ada Lovelace", "ada@example.com"],
    ["Grace Hopper", "grace@example.com"],
    ["Edsger Dijkstra", "edsger@example.com"],
  ];
  for (const [name, email] of people) {
    await api.query(social, "CREATE (:Person:Entity {name: $name, email: $email})", { name, email });
  }
  for (const [a, b] of [
    ["grace@example.com", "ada@example.com"],
    ["edsger@example.com", "ada@example.com"],
    ["ada@example.com", "grace@example.com"],
  ]) {
    await api.query(social, "MATCH (x:Person {email: $a}), (y:Person {email: $b}) CREATE (x)-[:FOLLOWS]->(y)", {
      a,
      b,
    });
  }
  process.stdout.write("  social     3 people, 3 follows          (Cypher)\n");

  // Postgres. One statement per call: a prepared statement cannot carry two.
  for (const statement of [
    "CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE)",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, email TEXT NOT NULL, amount NUMERIC(10,2) NOT NULL)",
    "CREATE TABLE scores (email TEXT PRIMARY KEY, spend NUMERIC(12,2) NOT NULL DEFAULT 0, orders INTEGER NOT NULL DEFAULT 0)",
    "INSERT INTO customers VALUES (1, 'ada@example.com'), (2, 'grace@example.com'), (3, 'edsger@example.com')",
    `INSERT INTO orders VALUES (1, 'ada@example.com', 120.00), (2, 'ada@example.com', 650.49),
                               (3, 'grace@example.com', 573.25), (4, 'edsger@example.com', 275.75)`,
  ]) {
    await api.query(orders, statement);
  }
  process.stdout.write("  orders     3 customers, 4 orders        (Postgres)\n");

  await api.query(
    ledger,
    `CREATE TABLE payment (id INTEGER PRIMARY KEY, email TEXT NOT NULL, amount REAL NOT NULL);
     CREATE TABLE settled (email TEXT PRIMARY KEY, paid REAL NOT NULL);`,
  );
  await api.query(
    ledger,
    `INSERT INTO payment VALUES (1, 'ada@example.com', 700.00), (2, 'grace@example.com', 500.00),
                                (3, 'edsger@example.com', 275.75);`,
  );
  process.stdout.write("  ledger     3 payments                   (SQLite)\n");

  await api.query(
    telemetry,
    `CREATE TABLE session (email VARCHAR, seconds INTEGER);
     INSERT INTO session VALUES ('ada@example.com', 1200), ('ada@example.com', 300),
                                ('grace@example.com', 900), ('edsger@example.com', 60);
     CREATE TABLE scores (email VARCHAR PRIMARY KEY, seconds INTEGER, tier VARCHAR);`,
  );
  process.stdout.write("  telemetry  4 sessions                   (DuckDB)\n");

  rule("3. the analyst links all four");
  for (const [graph, engine, alias] of [
    [social, "relate", "social"],
    [orders, "pglite", "orders"],
    [ledger, "sqlite", "ledger"],
  ]) {
    await api.federate(analyst, { peer: graph.id, engine, token: graph.token, as: alias });
  }
  const token = await api.quackToken(telemetry);
  await api.peer(analyst, {
    alias: "telemetry",
    url: quackUrl(),
    token,
    headers: { "X-Durelate-Graph": telemetry.id },
  });
  // The graph again, this time as a graph: `cypher()` sends the statement to the
  // object that owns the data, so the traversal is the graph's own and a write
  // lands there during the statement. A federated link hands over rows; a cypher
  // peer hands over the statement.
  await api.peer(analyst, { alias: "social_graph", url: social.url, token: social.token });

  table(
    ["alias", "engine", "link", "writes"],
    [
      ["social", "relate", "federated", "diff, applied as Cypher"],
      ["orders", "pglite", "federated", "diff, applied as SQL"],
      ["ledger", "sqlite", "federated", "diff, applied as SQL"],
      ["telemetry", "duckdb", "quack peer", "during the statement"],
      ["social_graph", "relate", "cypher peer", "on the graph, during the statement"],
    ],
  );

  rule("4. one statement, four stores");
  const joined = await api.query(
    analyst,
    `SELECT s.email,
            (SELECT count(*) FROM orders.orders o WHERE o.email = s.email) AS orders,
            (SELECT sum(o.amount) FROM orders.orders o WHERE o.email = s.email) AS spend,
            (SELECT count(*) FROM social.FOLLOWS f WHERE f.target = s.id) AS followers,
            (SELECT sum(t.seconds) FROM telemetry.session t WHERE t.email = s.email) AS seconds
     FROM social.Person s
     ORDER BY s.email`,
  );
  table(joined.fields, joined.values);
  process.stdout.write(
    "\n  one SELECT: a Cypher element type, a Postgres table,\n" +
      "  a SQLite table and a DuckDB table, joined by email.\n",
  );

  rule("5. the answer goes back to all four, each in its own dialect");
  await api.query(
    analyst,
    `INSERT INTO orders.scores (email, spend, orders)
     SELECT email, sum(amount), count(*) FROM orders.orders GROUP BY email
     ON CONFLICT (email) DO UPDATE SET spend = excluded.spend, orders = excluded.orders`,
  );
  process.stdout.write("  orders     upserted                     (SQL, through a federated link)\n");

  await api.query(
    analyst,
    `INSERT INTO ledger.settled (email, paid)
     SELECT email, sum(amount) FROM ledger.payment GROUP BY email
     ON CONFLICT (email) DO UPDATE SET paid = excluded.paid`,
  );
  process.stdout.write("  ledger     upserted                     (SQL, through a federated link)\n");

  await api.query(
    analyst,
    `UPDATE social.Person SET score = s.spend, tier = CASE WHEN s.spend > 600 THEN 'gold' ELSE 'silver' END
     FROM (SELECT email, sum(amount) AS spend FROM orders.orders GROUP BY email) s
     WHERE social.Person.email = s.email`,
  );
  process.stdout.write("  social     SET on every node            (Cypher, through a federated link)\n");

  await api.query(
    analyst,
    `INSERT INTO telemetry.scores (email, seconds, tier)
     SELECT email, sum(seconds), 'gold' FROM telemetry.session GROUP BY email
     ON CONFLICT (email) DO UPDATE SET seconds = excluded.seconds`,
  );
  process.stdout.write("  telemetry  written during the statement (quack)\n");

  rule("6. the graph answers a pattern SQL cannot ask");
  // `[:FOLLOWS*1..2]` is a two-hop traversal. Over a row dump that is a
  // recursive join; here it is a pattern, and the graph walks it in one pass.
  // The rows come back to be joined with Postgres, which is the point — the
  // graph does what a graph is for and DuckDB does what a database is for.
  const traversal = await api.query(
    analyst,
    `SELECT p.email, p.reached_by, o.spend
     FROM cypher('${social.url}', '
          MATCH (p:Person)
          OPTIONAL MATCH (p)<-[:FOLLOWS*1..2]-(f)
          RETURN p.email AS email, count(DISTINCT f) AS reached_by
          ORDER BY email') AS p
     JOIN (SELECT email, sum(amount) AS spend FROM orders.orders GROUP BY email) o USING (email)
     ORDER BY p.email`,
  );
  table(["email", "reachable within 2 hops", "spend (Postgres)"], traversal.values);

  // And a write only the graph can make: the gold member follows everyone she
  // does not already follow. The analyst has the tier; the graph has the edges,
  // and MERGE is what makes it "does not already".
  const merged = await api.query(
    analyst,
    `SELECT * FROM cypher('${social.url}', '
          MATCH (a:Person), (b:Person)
          WHERE a.tier = "gold" AND a <> b
          MERGE (a)-[:FOLLOWS]->(b)', 'read_write')`,
  );
  const created = String(merged.values[0]?.[0] ?? "").match(/"relationships_created":(\d+)/)?.[1] ?? "?";
  process.stdout.write(`  social      ${created} edge(s) created by the graph itself\n`);

  rule("7. each store answers for itself");
  const settled = await api.query(orders, "SELECT email, spend, orders FROM scores ORDER BY email");
  table(["email", "spend (Postgres NUMERIC)", "orders"], settled.values);
  const paid = await api.query(ledger, "SELECT email, paid FROM settled ORDER BY email");
  table(["email", "paid (SQLite REAL)"], paid.values);
  const tiers = await api.query(social, "MATCH (p:Person) RETURN p.email, p.tier ORDER BY p.email");
  table(["email", "tier (a Cypher property)"], tiers.values);
  const sessions = await api.query(telemetry, "SELECT email, seconds FROM scores ORDER BY email");
  table(["email", "seconds (DuckDB)"], sessions.values);

  rule("8. clean up");
  for (const graph of [analyst, telemetry, ledger, orders, social]) await api.destroy(graph);
  process.stdout.write("  five databases archived\n\n");
};

main().catch((error) => {
  console.error(`\n\u001b[31m${error.message}\u001b[0m`);
  process.exit(1);
});
