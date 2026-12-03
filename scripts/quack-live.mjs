#!/usr/bin/env node
/**
 * Two DuckDB Durable Objects, on live Cloudflare, reading and writing each
 * other's data.
 *
 * Everything here crosses a real network boundary between two objects in the
 * `durelate-duckdb` Worker. Nothing is simulated: `beta` fetches `alpha`'s
 * exported bytes over HTTP, mounts them, writes into them, and pushes the
 * modified bytes back through `alpha`'s own import route.
 *
 *   node scripts/quack-live.mjs [base-url]
 *
 * Needs `DURELATE_ADMIN_TOKEN` in the environment (or `.env.local`).
 */

import { readFileSync } from "node:fs";

const env = (() => {
  if (process.env.DURELATE_ADMIN_TOKEN) return process.env;
  try {
    const text = readFileSync(new URL("../.env.local", import.meta.url), "utf8");
    return { ...Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => {
      const at = l.indexOf("=");
      return [l.slice(0, at).trim(), l.slice(at + 1).trim().replace(/^["']|["']$/g, "")];
    })), ...process.env };
  } catch {
    return process.env;
  }
})();

const BASE = (process.argv[2] ?? "https://durelate-api-live-orchid-23bdkmfyy6dkvs4s.mirri.workers.dev").replace(/\/$/, "");
const ADMIN = env.DURELATE_ADMIN_TOKEN;
if (!ADMIN) {
  console.error("DURELATE_ADMIN_TOKEN is required");
  process.exit(1);
}

const step = (text) => console.log(`\n\x1b[1m${text}\x1b[0m`);
const ok = (text) => console.log(`  \x1b[32m✓\x1b[0m ${text}`);
const fail = (text) => {
  console.log(`  \x1b[31m✗\x1b[0m ${text}`);
  process.exitCode = 1;
};

const call = async (path, { method = "GET", token, body, raw = false } = {}) => {
  const started = Date.now();
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { text };
  }
  return { status: response.status, body: parsed, ms: Date.now() - started, headers: response.headers };
};

const query = async (graph, statement, parameters) => {
  const response = await call(`/db/${graph.id}/query/v2`, {
    method: "POST",
    token: graph.token,
    body: { statement, ...(parameters ? { parameters } : {}) },
  });
  return response;
};

const rows = async (graph, statement) => {
  const response = await query(graph, statement);
  if (response.status !== 200) {
    throw new Error(`${response.status}: ${JSON.stringify(response.body).slice(0, 300)}`);
  }
  return response.body.data?.values ?? [];
};

const main = async () => {
  console.log(`durelate · ${BASE}`);

  step("1. an operator mints a tenant");
  const tenant = await call("/tenants", { method: "POST", token: ADMIN, body: { name: `quack-${Date.now()}` } });
  if (tenant.status !== 201) throw new Error(`tenant: ${tenant.status} ${JSON.stringify(tenant.body)}`);
  const key = tenant.body.key;
  ok(`tenant ${tenant.body.id}`);

  step("2. two DuckDB databases, in two Durable Objects");
  const make = async (name) => {
    const minted = await call("/graphs", { method: "POST", token: key, body: { name, engine: "duckdb" } });
    if (minted.status !== 201) throw new Error(`graph ${name}: ${minted.status} ${JSON.stringify(minted.body)}`);
    return minted.body;
  };
  const alpha = await make("alpha-duck");
  const beta = await make("beta-duck");
  ok(`alpha ${alpha.id}`);
  ok(`beta  ${beta.id}`);

  step("3. alpha writes a table of its own");
  await rows(alpha, "CREATE TABLE city (name VARCHAR, people INTEGER)");
  await rows(alpha, "INSERT INTO city VALUES ('Lisbon', 545000)");
  ok(`alpha.city = ${JSON.stringify(await rows(alpha, "SELECT name FROM city"))}`);

  step("4. beta mounts alpha over HTTP, writable, with alpha's owner credential");
  const mounted = await call(`/graphs/${beta.id}/attach`, {
    method: "POST",
    token: beta.token,
    body: { peer: alpha.id, token: alpha.token, as: "alpha", writable: true },
  });
  if (mounted.status !== 200) throw new Error(`attach: ${mounted.status} ${JSON.stringify(mounted.body)}`);
  ok(`beta mounted ${mounted.body.bytes} bytes of alpha as "${mounted.body.attached}" (${mounted.ms} ms)`);
  ok(`tables visible: ${JSON.stringify(mounted.body.tables)}`);

  step("5. beta reads alpha's rows through the mount");
  const read = await rows(beta, "SELECT name, people FROM alpha.city");
  ok(`beta sees alpha.city = ${JSON.stringify(read)}`);

  step("6. beta writes into alpha's database through the mount");
  await rows(beta, "INSERT INTO alpha.city VALUES ('Porto', 231800)");
  ok(`beta sees alpha.city = ${JSON.stringify(await rows(beta, "SELECT name FROM alpha.city ORDER BY name"))}`);
  const beforeFlush = await rows(alpha, "SELECT name FROM city ORDER BY name");
  ok(`alpha, not yet flushed, still has = ${JSON.stringify(beforeFlush)}`);

  step("7. beta flushes the modified bytes back to alpha's own import route");
  const flushed = await call(`/graphs/${beta.id}/attach/alpha/flush`, {
    method: "POST",
    token: beta.token,
    body: { token: alpha.token },
  });
  if (flushed.status !== 200) throw new Error(`flush: ${flushed.status} ${JSON.stringify(flushed.body)}`);
  ok(`wrote ${flushed.body.bytes} bytes back to alpha (${flushed.ms} ms)`);
  const afterFlush = await rows(alpha, "SELECT name FROM city ORDER BY name");
  ok(`alpha now has = ${JSON.stringify(afterFlush)}`);
  if (afterFlush.length !== 2) fail("alpha did not receive beta's write");
  else ok("alpha received beta's write");

  step("8. the other direction: alpha mounts beta, writes, flushes");
  await rows(beta, "CREATE TABLE note (text VARCHAR)");
  const back = await call(`/graphs/${alpha.id}/attach`, {
    method: "POST",
    token: alpha.token,
    body: { peer: beta.id, token: beta.token, as: "beta", writable: true },
  });
  if (back.status !== 200) throw new Error(`attach back: ${back.status} ${JSON.stringify(back.body)}`);
  await rows(alpha, "INSERT INTO beta.note VALUES ('quack')");
  const flushedBack = await call(`/graphs/${alpha.id}/attach/beta/flush`, {
    method: "POST",
    token: alpha.token,
    body: { token: beta.token },
  });
  if (flushedBack.status !== 200) throw new Error(`flush back: ${flushedBack.status} ${JSON.stringify(flushedBack.body)}`);
  const note = await rows(beta, "SELECT text FROM note");
  ok(`beta.note = ${JSON.stringify(note)}`);
  if (note[0]?.[0] !== "quack") fail("beta did not receive alpha's write");
  else ok("beta received alpha's write");

  step("9. a stale write-back is refused instead of overwriting");
  const stale = await call(`/graphs/${alpha.id}/attach`, {
    method: "POST",
    token: alpha.token,
    body: { peer: beta.id, token: beta.token, as: "beta2", writable: true },
  });
  if (stale.status !== 200) throw new Error(`re-attach: ${stale.status} ${JSON.stringify(stale.body)}`);
  await rows(alpha, "INSERT INTO beta2.note VALUES ('from-alpha')");
  // beta moves on while alpha's mount is still open.
  await rows(beta, "INSERT INTO note VALUES ('from-beta')");
  const conflict = await call(`/graphs/${alpha.id}/attach/beta2/flush`, {
    method: "POST",
    token: alpha.token,
    body: { token: beta.token },
  });
  if (conflict.status === 409) ok(`refused with 409: ${conflict.body.errors?.[0]?.message ?? ""}`);
  else fail(`expected 409, got ${conflict.status}`);
  ok(`beta kept its own write: ${JSON.stringify(await rows(beta, "SELECT text FROM note ORDER BY text"))}`);

  step("10. read-only mounts stay read-only");
  const readToken = await call(`/graphs/${alpha.id}/tokens`, {
    method: "POST",
    token: alpha.token,
    body: { mode: "read", name: "peer-read" },
  });
  const readMount = await call(`/graphs/${beta.id}/attach`, {
    method: "POST",
    token: beta.token,
    body: { peer: alpha.id, token: readToken.body.token, as: "alpha_ro" },
  });
  ok(`mounted read-only: ${readMount.body.writable === false}`);
  const refused = await query(beta, "INSERT INTO alpha_ro.city VALUES ('Braga', 193000)");
  if (refused.status === 400) {
    ok(`write refused: ${refused.body.errors?.[0]?.code}`);
    console.log(`    ${refused.body.errors?.[0]?.message}`);
  }
  else fail(`expected the write to be refused, got ${refused.status}`);

  step("done");
};

main().catch((error) => {
  console.error("\n\x1b[31mFAILED\x1b[0m", error.message);
  process.exitCode = 1;
});
