#!/usr/bin/env node
/**
 * Two DuckDB Durable Objects on live Cloudflare, one writing through the other
 * over quack.
 *
 * Nothing is simulated. The analyst object attaches the warehouse object as a
 * real remote catalog, reads it, writes to it, and rolls a write back — across
 * two objects in two Workers, through a real network hop and the protocol
 * DuckDB itself uses between databases.
 *
 *   node scripts/quack-peer-live.mjs [base-url]
 *
 * Needs `DURELATE_ADMIN_TOKEN` in the environment (or `.env.local`).
 */

import { readFileSync } from "node:fs";

const env = (() => {
  if (process.env.DURELATE_ADMIN_TOKEN) return process.env;
  try {
    const text = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
    const parsed = Object.fromEntries(
      text
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at).trim(), line.slice(at + 1).trim().replace(/^["']|["']$/g, "")];
        }),
    );
    return { ...parsed, ...process.env };
  } catch {
    return process.env;
  }
})();

const BASE = (process.argv[2] ?? "https://durelate-api-live-orchid-23bdkmfyy6dkvs4s.mirri.workers.dev").replace(/\/$/, "");
const HOST = new URL(BASE).host;
const ADMIN = env.DURELATE_ADMIN_TOKEN;
if (!ADMIN) {
  console.error("DURELATE_ADMIN_TOKEN is required");
  process.exit(1);
}

const step = (text) => console.log(`\n\x1b[1m${text}\x1b[0m`);
const ok = (text) => console.log(`  \x1b[32m✓\x1b[0m ${text}`);
const bad = (text) => {
  console.log(`  \x1b[31m✗\x1b[0m ${text}`);
  process.exitCode = 1;
};

const call = async (path, { method = "GET", token, body } = {}) => {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { text };
  }
  return { status: response.status, body: parsed };
};

const rows = async (graph, statement) => {
  const response = await call(`/db/${graph.id}/query/v2`, {
    method: "POST",
    token: graph.token,
    body: { statement },
  });
  if (response.status !== 200) throw new Error(`${response.status}: ${JSON.stringify(response.body).slice(0, 400)}`);
  return response.body.data?.values ?? [];
};

const createGraph = async (key, name) => {
  const minted = await call("/graphs", { method: "POST", token: key, body: { name, engine: "duckdb" } });
  if (minted.status !== 201) throw new Error(`graph: ${minted.status} ${JSON.stringify(minted.body)}`);
  return minted.body;
};

const main = async () => {
  console.log(`durelate · ${BASE}`);

  step("1. a tenant, and two DuckDB databases");
  const tenant = await call("/tenants", { method: "POST", token: ADMIN, body: { name: `quack-${Date.now()}` } });
  if (tenant.status !== 201) throw new Error(`tenant: ${tenant.status} ${JSON.stringify(tenant.body)}`);
  const key = tenant.body.key;
  const warehouse = await createGraph(key, "warehouse");
  const analyst = await createGraph(key, "analyst");
  ok(`warehouse ${warehouse.id}, analyst ${analyst.id}`);

  step("2. the warehouse has something to read");
  await rows(warehouse, "CREATE TABLE shipment (id INTEGER, port VARCHAR)");
  await rows(warehouse, "INSERT INTO shipment VALUES (1, 'Rotterdam'), (2, 'Porto')");
  ok(`${(await rows(warehouse, "SELECT count(*) FROM shipment"))[0][0]} rows`);

  step("3. the analyst asks for the warehouse's quack token");
  const issued = await call(`/graphs/${warehouse.id}/quack/token`, { token: warehouse.token });
  if (issued.status !== 200) throw new Error(`token: ${issued.status} ${JSON.stringify(issued.body)}`);
  const token = issued.body.token;
  ok(`token ${token.slice(0, 8)}… (${token.length} chars)`);

  step("4. the analyst attaches it as a peer");
  const attached = await call(`/graphs/${analyst.id}/peer`, {
    method: "POST",
    token: analyst.token,
    body: {
      alias: "warehouse",
      url: `quack:${HOST}:443`,
      token,
      headers: { "X-Durelate-Graph": warehouse.id },
    },
  });
  if (attached.status !== 200) throw new Error(`attach: ${attached.status} ${JSON.stringify(attached.body)}`);
  ok(`attached as warehouse`);

  step("5. a statement in the analyst reads the warehouse");
  const read = await rows(analyst, "SELECT id, port FROM warehouse.shipment ORDER BY id");
  if (JSON.stringify(read) === JSON.stringify([[1, "Rotterdam"], [2, "Porto"]])) ok(JSON.stringify(read));
  else bad(`expected Rotterdam and Porto, got ${JSON.stringify(read)}`);

  step("6. a statement in the analyst WRITES the warehouse");
  await rows(analyst, "INSERT INTO warehouse.shipment VALUES (3, 'Algeciras')");
  const afterInsert = await rows(warehouse, "SELECT id, port FROM shipment ORDER BY id");
  if (afterInsert.some((row) => row[1] === "Algeciras")) ok(`the warehouse has it: ${JSON.stringify(afterInsert)}`);
  else bad(`the write did not land: ${JSON.stringify(afterInsert)}`);

  step("7. a rollback reaches the warehouse");
  await rows(analyst, "BEGIN");
  await rows(analyst, "INSERT INTO warehouse.shipment VALUES (4, 'Gdansk')");
  await rows(analyst, "ROLLBACK");
  const afterRollback = await rows(warehouse, "SELECT id, port FROM shipment ORDER BY id");
  if (afterRollback.some((row) => row[1] === "Gdansk")) bad(`Gdansk survived the rollback: ${JSON.stringify(afterRollback)}`);
  else ok(`Gdansk is gone: ${JSON.stringify(afterRollback)}`);

  step("8. the peer can be dropped");
  const dropped = await call(`/graphs/${analyst.id}/peer/warehouse`, { method: "DELETE", token: analyst.token });
  if (dropped.status === 200) ok("detached");
  else bad(`detach: ${dropped.status} ${JSON.stringify(dropped.body)}`);

  console.log(process.exitCode ? "\n\x1b[31mFAILED\x1b[0m" : "\n\x1b[32mall green\x1b[0m");
};

main().catch((error) => {
  console.error(`\n\x1b[31m${error.message}\x1b[0m`);
  process.exit(1);
});
