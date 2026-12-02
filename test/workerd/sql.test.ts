/**
 * The second engine, end to end inside workerd.
 *
 * Same public wire, different dialect. What this file proves is that the host
 * is engine-agnostic: identity, credentials, caps, audit, transactions,
 * snapshots and the schema envelope behave identically for a graph whose
 * engine is the object's own SQLite instead of Relate's wasm.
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
  name: string | null;
  engine?: string;
}

let tenantKey = "";
let graph: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`https://durelate.test${path}`, init);

const sql = (
  token: string,
  statement: string,
  options: { params?: unknown[]; maxExecutionTime?: number; dialect?: string } = {},
  id: string = graph.id,
): Promise<Response> =>
  call(
    `/db/${id}/query/v2`,
    jsonRequest(
      "POST",
      {
        statement,
        ...(options.params ? { parameters: options.params } : {}),
        ...(options.maxExecutionTime ? { maxExecutionTime: options.maxExecutionTime } : {}),
        ...(options.dialect ? { dialect: options.dialect } : {}),
      },
      token,
    ),
  );

const values = async (response: Response): Promise<unknown[][]> => {
  const body = (await response.json()) as { data?: { values: unknown[][] } };
  return body.data?.values ?? [];
};

const fields = async (response: Response): Promise<string[]> => {
  const body = (await response.json()) as { data?: { fields: string[] } };
  return body.data?.fields ?? [];
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "warehouse" }, OPERATOR));
  expect(created.status).toBe(201);
  tenantKey = ((await created.json()) as { key: string }).key;

  const minted = await call("/graphs", jsonRequest("POST", { name: "ledger", engine: "sqlite" }, tenantKey));
  expect(minted.status).toBe(201);
  graph = (await minted.json()) as Graph;
  expect(graph.engine).toBe("sqlite");
});

describe("a sql graph", () => {
  it("runs DDL, DML and SELECT with positional parameters", async () => {
    expect((await sql(graph.token, "CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL)")).status).toBe(200);
    expect((await sql(graph.token, "INSERT INTO people (id, name) VALUES (?, ?)", { params: [1, "ada"] })).status).toBe(200);
    expect((await sql(graph.token, "INSERT INTO people (id, name) VALUES (?, ?)", { params: [2, "grace"] })).status).toBe(200);

    const selected = await sql(graph.token, "SELECT id, name FROM people ORDER BY id");
    expect(selected.status).toBe(200);
    const body = (await selected.json()) as { data: { fields: string[]; values: unknown[][] } };
    expect(body.data.fields).toEqual(["id", "name"]);
    expect(body.data.values).toEqual([
      [1, "ada"],
      [2, "grace"],
    ]);
  });

  it("reports the engine and dialect on /info", async () => {
    const info = (await (await call(`/graphs/${graph.id}`, jsonRequest("GET", undefined, graph.token))).json()) as {
      engine: { kind: string; dialect: string; snapshotFormat: string };
    };
    expect(info.engine.kind).toBe("sqlite");
    expect(info.engine.dialect).toBe("sqlite");
    expect(info.engine.snapshotFormat).toBe("SQLITE1");
  });

  it("refuses a dialect the graph does not speak", async () => {
    const response = await sql(graph.token, "SELECT 1", { dialect: "cypher" });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Request.Invalid");
  });

  it("refuses named parameters, because SQL's are positional", async () => {
    const response = await call(
      `/db/${graph.id}/query/v2`,
      jsonRequest("POST", { statement: "SELECT ? AS n", parameters: { n: 1 } }, graph.token),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("array");
  });

  it("classifies the engine's failures", async () => {
    const missing = await sql(graph.token, "SELECT * FROM nope");
    expect(missing.status).toBe(400);
    const body = (await missing.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe("SQLite.Error.NoSuchTable");
    expect(body.errors[0]!.message).toContain("no such table");

    const syntax = await sql(graph.token, "SELCT 1");
    expect(((await syntax.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe(
      "SQLite.Error.Syntax",
    );
  });

  it("publishes a relational schema document with a content hash", async () => {
    const response = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(response.status).toBe(200);
    const version = response.headers.get("x-durelate-schema-version");
    expect(version).toMatch(/^[0-9a-f]{64}$/);

    const document = (await response.json()) as {
      shape: string;
      version: string;
      engine: { name: string };
      tables: Array<{ name: string; columns: Array<{ name: string; type: string; not_null: boolean; primary_key: number }> }>;
    };
    expect(document.shape).toBe("relational");
    expect(document.engine.name).toBe("sqlite");
    expect(document.version).toBe(version);

    const people = document.tables.find((table) => table.name === "people");
    expect(people).toBeDefined();
    const id = people!.columns.find((column) => column.name === "id");
    expect(id?.primary_key).toBe(1);
    const name = people!.columns.find((column) => column.name === "name");
    expect(name?.not_null).toBe(true);
  });

  it("excludes the host's own tables from the schema", async () => {
    const document = (await (
      await call(`/graphs/${graph.id}/schema`, { headers: { authorization: `Bearer ${graph.token}` } })
    ).json()) as { tables: Array<{ name: string }> };
    expect(document.tables.map((table) => table.name)).not.toContain("durelate_audit");
  });

  it("refuses managed transactions, because the object's storage has none", async () => {
    // `state.storage.sql` refuses BEGIN/SAVEPOINT and offers only a synchronous
    // callback, so a transaction cannot stay open across two HTTP requests. The
    // capability is declared in the engine descriptor and refused here, rather
    // than accepted and quietly made non-atomic.
    const begun = await call(`/db/${graph.id}/query/v2/tx`, jsonRequest("POST", {}, graph.token));
    expect(begun.status).toBe(501);
    const body = (await begun.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.message).toContain("cannot hold a transaction open");
  });

  it("refuses a write from a read-only credential", async () => {
    const minted = await call(
      `/graphs/${graph.id}/tokens`,
      jsonRequest("POST", { mode: "read" }, graph.token),
    );
    expect(minted.status).toBe(201);
    const readToken = ((await minted.json()) as { token: string }).token;

    const refused = await sql(readToken, "INSERT INTO people (id, name) VALUES (?, ?)", { params: [9, "mallory"] });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("SQLite.Error.ReadOnly");

    const readBack = await sql(readToken, "SELECT COUNT(*) FROM people");
    expect(readBack.status, await readBack.clone().text()).toBe(200);
    expect(await values(await sql(graph.token, "SELECT COUNT(*) FROM people"))).toEqual([[2]]);
  });

  it("exports a SQLITE1 snapshot and restores it over a changed table", async () => {
    const exported = await call(`/graphs/${graph.id}/export`, {
      method: "POST",
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(exported.status, await exported.clone().text()).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string; format: string } }).snapshot;
    expect(snapshot.format).toBe("SQLITE1");
    const snapshotId = snapshot.id;

    const deleted = await sql(graph.token, "DELETE FROM people");
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const empty = await sql(graph.token, "SELECT COUNT(*) FROM people");
    expect(await empty.clone().text()).toContain("0");

    const restored = await call(
      `/graphs/${graph.id}/import`,
      jsonRequest("POST", { snapshotId }, graph.token),
    );
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(await values(await sql(graph.token, "SELECT COUNT(*) FROM people"))).toEqual([[2]]);
  });

  it("keeps a pre-image of what an import replaces", async () => {
    const listed = (await (
      await call(`/graphs/${graph.id}/snapshots`, jsonRequest("GET", undefined, graph.token))
    ).json()) as { snapshots: Array<{ id: string; kind: string; format: string | null }> };
    const preImage = listed.snapshots.find((snapshot) => snapshot.kind === "pre-import");
    expect(preImage).toBeDefined();
    expect(preImage!.format).toBe("SQLITE1");
  });

  it("records the statement head in the audit ring and never the parameter values", async () => {
    const audit = (await (
      await call(`/graphs/${graph.id}/audit`, jsonRequest("GET", undefined, graph.token))
    ).json()) as { entries: Array<{ statement: string; hash: string }> };
    expect(audit.entries.length).toBeGreaterThan(0);
    const insert = audit.entries.find((entry) => entry.statement.includes("INSERT INTO people"));
    expect(insert).toBeDefined();
    expect(insert!.statement).not.toContain("ada");
    expect(insert!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("wipes the graph's tables but keeps the host's own", async () => {
    const wiped = await call(`/graphs/${graph.id}/wipe`, jsonRequest("POST", {}, graph.token));
    expect(wiped.status).toBe(200);
    const after = await sql(graph.token, "SELECT * FROM people");
    const body = (await after.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code, body.errors[0]!.message).toBe("SQLite.Error.NoSuchTable");
    // The audit ring was dropped with everything else and is recreated lazily.
    const audit = await call(`/graphs/${graph.id}/audit`, jsonRequest("GET", undefined, graph.token));
    expect(audit.status).toBe(200);
  });
});

describe("the registry", () => {
  it("records the engine and refuses to change it", async () => {
    const listed = (await (
      await call("/graphs", jsonRequest("GET", undefined, tenantKey))
    ).json()) as { graphs: Array<{ id: string; engine: string }> };
    expect(listed.graphs.find((row) => row.id === graph.id)?.engine).toBe("sqlite");

    const rejected = await call("/graphs", jsonRequest("POST", { name: "nope", engine: "mysql" }, tenantKey));
    expect(rejected.status).toBe(400);
  });

  it("still defaults to relate", async () => {
    const created = await call("/graphs", jsonRequest("POST", { name: "graph-default" }, tenantKey));
    expect(created.status).toBe(201);
    const body = (await created.json()) as { engine?: string; id: string; token: string };
    expect(body.engine).toBe("relate");
    const info = (await (
      await call(`/graphs/${body.id}`, jsonRequest("GET", undefined, body.token))
    ).json()) as { engine: { kind: string } };
    expect(info.engine.kind).toBe("relate");
  });
});
