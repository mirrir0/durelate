/**
 * PostgreSQL, end to end inside workerd.
 *
 * The third engine, and the only one that made the host change: PGlite suspends
 * mid-statement, so the engine contract is async. What this file proves is that
 * a real Postgres — its own parser, planner and WAL — runs in a Durable Object,
 * stores its filesystem in the object's SQLite, and answers the same wire as
 * the other two engines.
 */

import { SELF, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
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
  engine?: string;
}

let tenantKey = "";
let graph: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`https://durelate.test${path}`, init);

const sql = (
  token: string,
  statement: string,
  options: { params?: unknown[]; dialect?: string } = {},
  id: string = graph.id,
): Promise<Response> =>
  call(
    `/db/${id}/query/v2`,
    jsonRequest(
      "POST",
      {
        statement,
        ...(options.params ? { parameters: options.params } : {}),
        ...(options.dialect ? { dialect: options.dialect } : {}),
      },
      token,
    ),
  );

const values = async (response: Response): Promise<unknown[][]> => {
  const body = (await response.json()) as { data?: { values: unknown[][] } };
  return body.data?.values ?? [];
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "pg" }, OPERATOR));
  tenantKey = ((await created.json()) as { key: string }).key;
  const minted = await call("/graphs", jsonRequest("POST", { name: "warehouse", engine: "pglite" }, tenantKey));
  expect(minted.status).toBe(201);
  graph = (await minted.json()) as Graph;
  expect(graph.engine).toBe("pglite");
}, 120_000);

describe("a postgres graph", () => {
  it("runs a real PostgreSQL", async () => {
    const version = await sql(graph.token, "SELECT version() AS v");
    expect(version.status, await version.clone().text()).toBe(200);
    const body = (await version.json()) as { data: { values: unknown[][] } };
    expect(String(body.data.values[0]![0])).toContain("PostgreSQL 18");
    expect(await values(await sql(graph.token, "SELECT 1 + 1 AS n"))).toEqual([[2]]);
  }, 120_000);

  it("runs DDL, DML and SELECT with positional parameters", async () => {
    expect(
      (
        await sql(
          graph.token,
          "CREATE TABLE people (id serial PRIMARY KEY, name text NOT NULL, born date)",
        )
      ).status,
    ).toBe(200);
    expect(
      (await sql(graph.token, "INSERT INTO people (name, born) VALUES ($1, $2)", { params: ["ada", "1815-12-10"] }))
        .status,
    ).toBe(200);
    expect(
      (await sql(graph.token, "INSERT INTO people (name, born) VALUES ($1, $2)", { params: ["grace", null] })).status,
    ).toBe(200);

    const selected = await sql(graph.token, "SELECT id, name FROM people ORDER BY id");
    const body = (await selected.json()) as { data: { fields: string[]; values: unknown[][] } };
    expect(body.data.fields).toEqual(["id", "name"]);
    expect(body.data.values).toEqual([
      [1, "ada"],
      [2, "grace"],
    ]);
  }, 120_000);

  it("classifies Postgres errors by SQLSTATE", async () => {
    const missing = await sql(graph.token, "SELECT * FROM nope");
    expect(missing.status).toBe(400);
    const body = (await missing.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe("Postgres.Error.42P01");
    expect(body.errors[0]!.message).toContain("nope");

    const syntax = await sql(graph.token, "SELCT 1");
    expect(((await syntax.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe(
      "Postgres.Error.42601",
    );
  }, 120_000);

  it("publishes a relational schema from the catalog", async () => {
    const response = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      shape: string;
      engine: { name: string };
      version: string;
      tables: Array<{ name: string; columns: Array<{ name: string; primary_key: boolean; not_null: boolean }> }>;
    };
    expect(document.shape).toBe("relational");
    expect(document.engine.name).toBe("postgres");
    expect(document.version).toBe(response.headers.get("x-durelate-schema-version"));

    const people = document.tables.find((table) => table.name === "people");
    expect(people).toBeDefined();
    expect(people!.columns.find((column) => column.name === "id")?.primary_key).toBe(true);
    expect(people!.columns.find((column) => column.name === "name")?.not_null).toBe(true);
  }, 120_000);

  it("commits and rolls back managed transactions", async () => {
    const begun = await call(`/db/${graph.id}/query/v2/tx`, jsonRequest("POST", {}, graph.token));
    expect(begun.status).toBe(201);
    const txId = ((await begun.json()) as { transaction: { id: string } }).transaction.id;

    const inserted = await call(
      `/db/${graph.id}/query/v2/tx/${txId}`,
      jsonRequest("POST", { statement: "INSERT INTO people (name) VALUES ($1)", parameters: ["alan"] }, graph.token),
    );
    expect(inserted.status).toBe(200);

    const rolled = await call(`/db/${graph.id}/query/v2/tx/${txId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(rolled.status).toBe(202);
    expect(await values(await sql(graph.token, "SELECT count(*) FROM people"))).toEqual([[2]]);

    const second = await call(`/db/${graph.id}/query/v2/tx`, jsonRequest("POST", {}, graph.token));
    const secondId = ((await second.json()) as { transaction: { id: string } }).transaction.id;
    await call(
      `/db/${graph.id}/query/v2/tx/${secondId}`,
      jsonRequest("POST", { statement: "INSERT INTO people (name) VALUES ($1)", parameters: ["alan"] }, graph.token),
    );
    const committed = await call(
      `/db/${graph.id}/query/v2/tx/${secondId}/commit`,
      jsonRequest("POST", {}, graph.token),
    );
    expect(committed.status).toBe(200);
    expect(await values(await sql(graph.token, "SELECT count(*) FROM people"))).toEqual([[3]]);
  }, 120_000);

  it("refuses a write from a read-only credential, and says so in Postgres's words", async () => {
    const minted = await call(`/graphs/${graph.id}/tokens`, jsonRequest("POST", { mode: "read" }, graph.token));
    const readToken = ((await minted.json()) as { token: string }).token;

    const refused = await sql(readToken, "INSERT INTO people (name) VALUES ($1)", { params: ["mallory"] });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Postgres.Error.25006");

    expect(await values(await sql(readToken, "SELECT count(*) FROM people"))).toEqual([[3]]);
  }, 120_000);

  it("exports a PGDATA1 snapshot", async () => {
    const exported = await call(`/graphs/${graph.id}/export`, jsonRequest("POST", {}, graph.token));
    expect(exported.status).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string; format: string; bytes: number } }).snapshot;
    expect(snapshot.format).toBe("PGDATA1");
    expect(snapshot.bytes).toBeGreaterThan(0);
  }, 120_000);

  /**
   * The image codec, on its own.
   *
   * A restore is a cold start by construction — PGlite's wasm memory is not
   * released by `close`, and two 64 MiB instances do not fit in one object — so
   * the *engine* path for a restore is the same one a first boot takes, which
   * every test in this file already exercises. What is worth pinning here is
   * that an image written from a live cluster reads back file for file.
   */
  it("round-trips a cluster image through the filesystem", async () => {
    const { SqliteFilesystem } = await import("../../src/engines/pglite-fs.ts");
    const { restoreFromStream, serializeCluster } = await import("../../src/engines/pglite-image.ts");

    const namespace = (env as unknown as { GRAPH: DurableObjectNamespace }).GRAPH;
    const stub = namespace.get(namespace.idFromName("g_01M8W1IMAGECODEC0000000000"));
    const out = await runInDurableObject(stub, async (_instance, state) => {
      const source = new SqliteFilesystem(state.storage as never, () => {});
      source.writeFile("/PG_VERSION", new TextEncoder().encode("18\n"));
      source.writeFile("/base/1/1259", new Uint8Array(20_000).fill(7), { mode: 0o100644 });
      const image = serializeCluster(source);

      const target = new SqliteFilesystem(state.storage as never, () => {});
      target.clear();
      await restoreFromStream(target, new Blob([image as unknown as ArrayBuffer]).stream());

      const files = target.listFiles().map((file) => `${file.path}:${file.size}`);
      const fd = target.open("/base/1/1259", "r");
      const buffer = new Uint8Array(20_000);
      const read = target.read(fd, buffer, 0, buffer.length, 0);
      target.close(fd);
      return { files, read, allSeven: buffer.every((byte) => byte === 7) };
    });

    expect(out.files).toEqual(["/:0", "/PG_VERSION:3", "/base/1/1259:20000"]);
    expect(out.read).toBe(20_000);
    expect(out.allSeven).toBe(true);
  }, 60_000);

  it("declares that it cannot restore in place", async () => {
    // PGlite's wasm memory is not released by `close` and a second 64 MiB
    // instance does not fit in a 128 MB object, so a restore cannot land in a
    // live object. The host says so instead of accepting the call.
    const exported = await call(`/graphs/${graph.id}/export`, jsonRequest("POST", {}, graph.token));
    const snapshotId = ((await exported.json()) as { snapshot: { id: string } }).snapshot.id;
    const imported = await call(
      `/graphs/${graph.id}/import`,
      jsonRequest("POST", { snapshotId }, graph.token),
    );
    expect(imported.status).toBe(501);
    const body = (await imported.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("cannot restore in place");
  }, 60_000);

  it("keeps its data when the object is evicted", async () => {
    // The point of the whole exercise: Postgres's filesystem is the object's
    // SQLite, so an evicted isolate must come back with the cluster intact.
    const namespace = (env as unknown as { GRAPH: DurableObjectNamespace }).GRAPH;
    const stub = namespace.get(namespace.idFromName(graph.id));
    await runInDurableObject(stub, async (_instance, state) => {
      state.abort("test: evict the object");
    }).catch(() => undefined);

    expect(await values(await sql(graph.token, "SELECT count(*) FROM people"))).toEqual([[3]]);
  }, 120_000);
});
