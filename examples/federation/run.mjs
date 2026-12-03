#!/usr/bin/env node
/**
 * Three databases, one query engine.
 *
 *   warehouse  (sqlite)   the operational record — customers and orders
 *   social     (relate)   the social graph — people and who follows whom
 *   lake       (duckdb)   the analytics database — reads both, writes both
 *
 * The script seeds the two stores, joins them in a single DuckDB statement, then
 * writes the result back into *both* — an upsert in SQLite, a `SET` in Cypher —
 * and finally joins the two write-backs to each other to prove they agree.
 *
 * This is the same example as `../../duckdb-relate/examples/run.py`, with the
 * copies removed. There, DuckDB attached a SQLite *file* and called a Relate
 * table function over a *file*; here it holds a live link to each database, and
 * the rows it reads are the peers' own.
 *
 *   node examples/federation/run.mjs --url http://127.0.0.1:8787
 *
 * Needs `DURELATE_ADMIN_TOKEN` in the environment, or in `.env.local`.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Analytics } from "./analytics.mjs";
import { Durelate } from "./client.mjs";
import { Graph } from "./graph.mjs";
import { Warehouse } from "./warehouse.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Read `.env.local` without a dependency, for the operator token. */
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

const rule = (title) => {
  process.stdout.write(`\n\u001b[1m${title}\u001b[0m\n`);
  process.stdout.write(`${"─".repeat(title.length)}\n`);
};

const table = (headers, rows) => {
  const widths = headers.map((header, index) =>
    Math.max(String(header).length, ...rows.map((row) => String(row[index] ?? "").length)),
  );
  const line = (cells) => `  ${cells.map((cell, index) => String(cell ?? "").padEnd(widths[index])).join("  ")}`;
  process.stdout.write(`${line(headers)}\n  ${widths.map((width) => "─".repeat(width)).join("  ")}\n`);
  for (const row of rows) process.stdout.write(`${line(row)}\n`);
};

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
};

const main = async () => {
  const env = { ...envLocal(), ...process.env };
  const url = arg("url", env.DURELATE_URL ?? "http://127.0.0.1:8787");
  // A deployed stack uses the operator token from `.env.local`; `wrangler dev`
  // uses the one in `wrangler.jsonc`, which is not a secret because it only
  // opens a local object.
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(url);
  const admin = arg("admin", local ? "local-operator-token" : env.DURELATE_ADMIN_TOKEN);
  if (!admin) {
    process.stderr.write("DURELATE_ADMIN_TOKEN is not set (or not in .env.local)\n");
    return 1;
  }

  const client = new Durelate(url, admin);
  const tenantKey = await client.mintTenant(`fed-${Date.now().toString(36)}`);

  const warehouseGraph = await client.createGraph(tenantKey, "warehouse", "sqlite");
  const socialGraph = await client.createGraph(tenantKey, "social", "relate");
  const lake = await client.createGraph(tenantKey, "lake", "duckdb");

  try {
    const warehouse = new Warehouse(client, warehouseGraph);
    const graph = new Graph(client, socialGraph);
    await warehouse.seed();
    await graph.seed();

    const analytics = new Analytics(client, lake, {
      warehouse: "warehouse",
      social: "social",
      warehouseGraph,
      graphGraph: socialGraph,
    });
    const links = await analytics.link();

    // ---- what each database knows on its own -----------------------------
    rule("SQLite, read by SQLite");
    const summary = await warehouse.summary();
    table(
      ["name", "country", "orders", "spend"],
      summary.values.map(([name, country, orders, spend]) => [name, country, orders, Number(spend).toFixed(2)]),
    );

    rule("Relate, read by Cypher");
    const people = await graph.people();
    table(
      ["name", "email", "followers"],
      people.map((person) => [person.name, person.email, person.followers]),
    );

    // ---- one statement over both ------------------------------------------
    rule("DuckDB: spend (SQLite) ⋈ followers (Relate)");
    process.stdout.write(
      `  ${links.sql.linked} and ${links.graph.linked} are linked; neither has a copy here\n`,
    );
    const scores = await analytics.scores();
    table(
      ["email", "spend", "orders", "followers", "tier"],
      scores.map((s) => [s.email, s.spend.toFixed(2), s.orders, s.followers, s.tier]),
    );

    // ---- write the result back into both ----------------------------------
    //
    // Both are one SQL statement. The warehouse one is an `INSERT … SELECT` and
    // the graph one is an `UPDATE`; neither is executed by the peer, because a
    // federated relation is a table this database holds. What reaches the owner
    // is the difference, applied there in that engine's own dialect.
    rule("Write back");
    await analytics.publishToSqlite();
    await analytics.publishToGraph();
    const warehouseRows = await warehouse.scoreCount();
    const graphRows = await graph.scoredCount();
    process.stdout.write(`  SQLite  INSERT … SELECT into warehouse.customer_scores → ${warehouseRows} rows\n`);
    process.stdout.write(`  Relate  UPDATE social.Person SET spend, tier       → ${graphRows} nodes\n`);

    // ---- and prove it, from each side's own client -------------------------
    rule("Read back with SQL, from the warehouse");
    const written = await warehouse.scores();
    table(
      ["email", "spend", "orders", "followers", "tier"],
      written.values.map(([email, spend, orders, followers, tier]) => [
        email,
        Number(spend).toFixed(2),
        orders,
        followers,
        tier,
      ]),
    );

    rule("Read back with Cypher, from the graph");
    const scored = (await graph.people()).filter((person) => person.tier !== null && person.tier !== undefined);
    table(
      ["name", "tier", "spend"],
      scored.map((person) => [person.name, person.tier, person.spend === null ? "—" : Number(person.spend).toFixed(2)]),
    );

    rule("Reconcile: warehouse tier = graph tier?");
    const disagreements = await analytics.reconcile();
    if (disagreements.length > 0) {
      table(
        ["email", "warehouse_tier", "graph_tier"],
        disagreements.map((row) => [row.email, row.warehouseTier, row.graphTier]),
      );
      process.stdout.write("\n  the two write-backs disagree — that is a bug, not a rounding error\n");
      return 1;
    }
    process.stdout.write(`  ${scores.length} rows agree across both databases\n`);
    process.stdout.write(
      `  ${scored.length} graph nodes carry a tier; ${scores.length - scored.length} customers have no node\n`,
    );

    rule("Clean up");
    for (const graph of [lake, socialGraph, warehouseGraph]) {
      await client.destroy(graph);
      process.stdout.write(`  destroyed ${graph.name}\n`);
    }
    return 0;
  } finally {
    // Nothing to close: the databases are objects, and an unreachable one is
    // cleaned up by the operator's prune route.
  }
};

process.exitCode = await main();
