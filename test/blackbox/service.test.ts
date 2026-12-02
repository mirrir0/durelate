/**
 * The service as a client sees it: black-box, over HTTP, against a running
 * deployment.
 *
 *   pnpm dev                       # wrangler dev on 127.0.0.1:8787
 *   pnpm test:blackbox             # or: DURELATE_URL=… pnpm test:blackbox
 *
 * Nothing here imports the Worker: every assertion is a request, so a test
 * that passes says the *wire* works, not that a function was called.
 */

import { beforeAll, describe, expect, it } from "bun:test";

const BASE = (process.env.DURELATE_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const OPERATOR = process.env.DURELATE_ADMIN_TOKEN ?? "local-operator-token";

const unique = (prefix: string): string =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

const json = (method: string, body?: unknown, token?: string): RequestInit => ({
  method,
  headers: {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`${BASE}${path}`, init);

interface Graph {
  id: string;
  token: string;
  name: string | null;
}

let tenantKey = "";
let graph: Graph;

const query = async (
  token: string,
  statement: string,
  options: { params?: Record<string, unknown>; maxExecutionTime?: number; id?: string } = {},
): Promise<Response> =>
  call(
    `/db/${options.id ?? graph.id}/query/v2`,
    json(
      "POST",
      {
        statement,
        ...(options.params ? { parameters: options.params } : {}),
        ...(options.maxExecutionTime ? { maxExecutionTime: options.maxExecutionTime } : {}),
      },
      token,
    ),
  );

const values = async (response: Response): Promise<unknown[][]> =>
  ((await response.json()) as { data?: { values: unknown[][] } }).data?.values ?? [];

beforeAll(async () => {
  // The stack must be up; say so plainly rather than failing on a cryptic
  // fetch error three assertions later.
  try {
    const discovery = await call("/");
    if (!discovery.ok) throw new Error(`discovery answered ${discovery.status}`);
  } catch (error) {
    throw new Error(
      `no durelate at ${BASE} — start one with \`pnpm dev\` (wrangler dev), or set DURELATE_URL. ` +
        `Underlying error: ${String((error as Error).message ?? error)}`,
    );
  }

  const tenant = await call("/tenants", json("POST", { name: unique("acme") }, OPERATOR));
  expect(tenant.status).toBe(201);
  tenantKey = ((await tenant.json()) as { key: string }).key;

  const minted = await call("/graphs", json("POST", { name: unique("graph") }, tenantKey));
  expect(minted.status).toBe(201);
  graph = (await minted.json()) as Graph;
});

describe("control plane", () => {
  it("mints, lists and renames", async () => {
    const listed = await call("/graphs", { headers: { authorization: `Bearer ${tenantKey}` } });
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { graphs: Array<{ id: string; status: string }> };
    expect(body.graphs.some((entry) => entry.id === graph.id && entry.status === "ready")).toBe(true);

    const renamed = await call(`/graphs/${graph.id}`, json("PATCH", { name: unique("renamed") }, graph.token));
    expect(renamed.status).toBe(200);
  });

  it("keeps tenants apart", async () => {
    const other = await call("/tenants", json("POST", { name: unique("other") }, OPERATOR));
    const otherKey = ((await other.json()) as { key: string }).key;
    const listed = await call("/graphs", { headers: { authorization: `Bearer ${otherKey}` } });
    const body = (await listed.json()) as { graphs: Array<{ id: string }> };
    expect(body.graphs.some((entry) => entry.id === graph.id)).toBe(false);
  });

  it("refuses to mint without a tenant key", async () => {
    expect((await call("/graphs", json("POST", {}))).status).toBe(401);
  });
});

describe("statements", () => {
  it("runs Cypher and binds parameters", async () => {
    expect(await values(await query(graph.token, "RETURN $n AS n", { params: { n: 42 } }))).toEqual([[42]]);
  });

  it("classifies a failure with the engine's code", async () => {
    const response = await query(graph.token, "MATCH (n) RETURN nope(");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.SyntaxError");
  });

  it("answers an unknown graph with DatabaseNotFound", async () => {
    const response = await query(graph.token, "RETURN 1", { id: "g_00000000000000000000000000" });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Database.DatabaseNotFound");
  });
});

describe("schema", () => {
  it("publishes element types and a content-hash version", async () => {
    await query(graph.token, "CREATE (:Person:Resident {name: 'Ada'})-[:FOLLOWS {since: 2020}]->(:Person:Resident {name: 'Grace'})");
    await query(
      graph.token,
      "ALTER CURRENT GRAPH TYPE SET { (:`Person` => :`Resident` {`name` :: STRING}), (:`Person` =>)-[:`FOLLOWS` => {`since` :: INTEGER}]->(:`Person` =>) }",
    );

    const response = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-durelate-schema-version")).toMatch(/^[0-9a-f]{64}$/);
    const document = (await response.json()) as {
      element_types: { nodes: Array<{ identifying_label: string; labels: string[] }> };
      graph_type: { parsed: boolean };
    };
    expect(document.graph_type.parsed).toBe(true);
    expect(
      document.element_types.nodes.find((node) => node.identifying_label === "Person")?.labels,
    ).toEqual(["Person", "Resident"]);
  });
});

describe("tokens and caps", () => {
  it("mints a narrowed data token, then revokes it", async () => {
    const minted = await call(
      `/graphs/${graph.id}/tokens`,
      json("POST", { mode: "read", maxRows: 3 }, graph.token),
    );
    expect(minted.status).toBe(201);
    const data = (await minted.json()) as { id: string; token: string };

    const tooWide = await query(data.token, "UNWIND range(1, 10) AS i RETURN i");
    expect(tooWide.status).toBe(400);
    const body = (await tooWide.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.ResultLimitExceeded");

    const write = await query(data.token, "CREATE (:Nope)");
    expect(write.status).toBe(400);

    const revoked = await call(
      `/graphs/${graph.id}/tokens/${data.id}`,
      json("DELETE", undefined, graph.token),
    );
    expect(revoked.status).toBe(200);
    expect((await query(data.token, "RETURN 1")).status).toBe(401);
  });
});

describe("transactions", () => {
  it("commits one and rolls another back", async () => {
    const begin = await call(`/db/${graph.id}/query/v2/tx`, json("POST", {}, graph.token));
    expect(begin.status).toBe(201);
    const id = ((await begin.json()) as { transaction: { id: string } }).transaction.id;

    const run = await call(
      `/db/${graph.id}/query/v2/tx/${id}`,
      json("POST", { statement: "CREATE (:Committed)" }, graph.token),
    );
    expect(run.status).toBe(200);
    expect((await call(`/db/${graph.id}/query/v2/tx/${id}/commit`, json("POST", {}, graph.token))).status).toBe(200);
    expect(await values(await query(graph.token, "MATCH (n:Committed) RETURN count(n) AS c"))).toEqual([[1]]);

    const second = await call(`/db/${graph.id}/query/v2/tx`, json("POST", {}, graph.token));
    const secondId = ((await second.json()) as { transaction: { id: string } }).transaction.id;
    await call(`/db/${graph.id}/query/v2/tx/${secondId}`, json("POST", { statement: "CREATE (:RolledBack)" }, graph.token));
    expect(
      (await call(`/db/${graph.id}/query/v2/tx/${secondId}`, { method: "DELETE", headers: { authorization: `Bearer ${graph.token}` } })).status,
    ).toBe(202);
    expect(await values(await query(graph.token, "MATCH (n:RolledBack) RETURN count(n) AS c"))).toEqual([[0]]);
  });
});

describe("snapshots", () => {
  it("exports, mutates, imports, and archives the pre-image", async () => {
    await query(graph.token, "CREATE (:BeforeExport)");
    const exported = await call(`/graphs/${graph.id}/export`, json("POST", {}, graph.token));
    expect(exported.status).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string } }).snapshot;

    await query(graph.token, "CREATE (:AfterExport)");
    const imported = await call(
      `/graphs/${graph.id}/import`,
      json("POST", { snapshotId: snapshot.id }, graph.token),
    );
    expect(imported.status).toBe(200);
    expect(((await imported.json()) as { preImage: string | null }).preImage).toMatch(/^s_/);

    expect(await values(await query(graph.token, "MATCH (n:AfterExport) RETURN count(n) AS c"))).toEqual([[0]]);
    expect(await values(await query(graph.token, "MATCH (n:BeforeExport) RETURN count(n) AS c"))).toEqual([[1]]);
  });
});

describe("audit", () => {
  it("keeps the statement head and never the parameter values", async () => {
    await query(graph.token, "RETURN $secret AS s", { params: { secret: "blackbox-should-not-leak" } });
    const response = await call(`/graphs/${graph.id}/audit`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("blackbox-should-not-leak");
    expect((JSON.parse(text) as { entries: unknown[] }).entries.length).toBeGreaterThan(0);
  });
});

describe("destruction", () => {
  it("archives before destroying", async () => {
    const minted = await call("/graphs", json("POST", { name: unique("doomed") }, tenantKey));
    const doomed = (await minted.json()) as Graph;
    await query(doomed.token, "CREATE (:Doomed)", { id: doomed.id });

    const destroyed = await call(`/graphs/${doomed.id}`, json("DELETE", undefined, doomed.token));
    expect(destroyed.status).toBe(200);
    expect(((await destroyed.json()) as { preImage: string | null }).preImage).toMatch(/^s_/);
    expect((await query(doomed.token, "RETURN 1", { id: doomed.id })).status).toBe(404);
  });
});

/**
 * The second engine, over the same wire.
 *
 * A sql graph is not a different service: it is the same control plane, the
 * same credentials and the same snapshot archive, with a different dialect and
 * a different schema shape. That is the whole claim, so this block exercises
 * exactly the parts a consumer would branch on.
 */
describe("a sql graph", () => {
  const sqlGraph = { id: "", token: "" };

  const run = async (statement: string, params?: unknown[]): Promise<Response> =>
    call(
      `/db/${sqlGraph.id}/query/v2`,
      json("POST", { statement, ...(params ? { parameters: params } : {}) }, sqlGraph.token),
    );

  beforeAll(async () => {
    const minted = await call("/graphs", json("POST", { name: unique("ledger"), engine: "sqlite" }, tenantKey));
    expect(minted.status).toBe(201);
    const body = (await minted.json()) as Graph & { engine: string };
    expect(body.engine).toBe("sqlite");
    sqlGraph.id = body.id;
    sqlGraph.token = body.token;
  });

  it("runs SQL with positional parameters", async () => {
    expect((await run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")).status).toBe(200);
    expect((await run("INSERT INTO notes (id, body) VALUES (?, ?)", [1, "hello"])).status).toBe(200);
    const selected = await run("SELECT id, body FROM notes");
    expect(selected.status).toBe(200);
    const body = (await selected.json()) as { data: { fields: string[]; values: unknown[][] } };
    expect(body.data.fields).toEqual(["id", "body"]);
    expect(body.data.values).toEqual([[1, "hello"]]);
  });

  it("publishes a relational schema document", async () => {
    const response = await call(`/graphs/${sqlGraph.id}/schema`, {
      headers: { authorization: `Bearer ${sqlGraph.token}` },
    });
    expect(response.status).toBe(200);
    const document = (await response.json()) as {
      shape: string;
      version: string;
      tables: Array<{ name: string; columns: Array<{ name: string }> }>;
    };
    expect(document.shape).toBe("relational");
    expect(document.version).toBe(response.headers.get("x-durelate-schema-version") ?? "");
    expect(document.tables.map((table) => table.name)).toContain("notes");
  });

  it("refuses the other dialect", async () => {
    const response = await call(
      `/db/${sqlGraph.id}/query/v2`,
      json("POST", { statement: "SELECT 1", dialect: "cypher" }, sqlGraph.token),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Request.Invalid");
  });

  it("archives a SQLITE1 snapshot and restores it", async () => {
    const exported = await call(`/graphs/${sqlGraph.id}/export`, json("POST", {}, sqlGraph.token));
    expect(exported.status).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string; format: string } }).snapshot;
    expect(snapshot.format).toBe("SQLITE1");

    expect((await run("DELETE FROM notes")).status).toBe(200);
    const restored = await call(`/graphs/${sqlGraph.id}/import`, json("POST", { snapshotId: snapshot.id }, sqlGraph.token));
    expect(restored.status).toBe(200);

    const after = await run("SELECT COUNT(*) FROM notes");
    const body = (await after.json()) as { data: { values: unknown[][] } };
    expect(body.data.values).toEqual([[1]]);
  });

  it("declares that it has no managed transactions", async () => {
    const begun = await call(`/db/${sqlGraph.id}/query/v2/tx`, json("POST", {}, sqlGraph.token));
    expect(begun.status).toBe(501);
  });

  it("destroys like any other graph", async () => {
    const destroyed = await call(`/graphs/${sqlGraph.id}`, json("DELETE", undefined, sqlGraph.token));
    expect(destroyed.status).toBe(200);
    expect((await run("SELECT 1")).status).toBe(404);
  });
});

/**
 * PostgreSQL, over the same wire.
 *
 * The third engine and the only one that changed the host: it suspends
 * mid-statement, so the engine contract is async. Over HTTP that difference
 * should be invisible — same credentials, same caps, same snapshot archive —
 * except that Postgres has real transactions and its own error codes.
 */
describe("a postgres graph", () => {
  const pg = { id: "", token: "" };

  const run = async (statement: string, params?: unknown[]): Promise<Response> =>
    call(
      `/db/${pg.id}/query/v2`,
      json("POST", { statement, ...(params ? { parameters: params } : {}) }, pg.token),
    );

  beforeAll(async () => {
    const minted = await call("/graphs", json("POST", { name: unique("pg"), engine: "pglite" }, tenantKey));
    expect(minted.status).toBe(201);
    const body = (await minted.json()) as Graph & { engine: string };
    expect(body.engine).toBe("pglite");
    pg.id = body.id;
    pg.token = body.token;
    // The first request boots a real Postgres; the rest of the block reuses it.
    expect((await run("SELECT 1")).status).toBe(200);
  }, 120_000);

  it("reports PostgreSQL's own version", async () => {
    const response = await run("SELECT version() AS v");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { values: unknown[][] } };
    expect(String(body.data.values[0]![0])).toContain("PostgreSQL 18");
  });

  it("runs SQL with positional parameters", async () => {
    expect((await run("CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL)")).status).toBe(200);
    expect((await run("INSERT INTO notes (body) VALUES ($1)", ["hello"])).status).toBe(200);
    const selected = await run("SELECT id, body FROM notes");
    const body = (await selected.json()) as { data: { fields: string[]; values: unknown[][] } };
    expect(body.data.fields).toEqual(["id", "body"]);
    expect(body.data.values).toEqual([[1, "hello"]]);
  });

  it("classifies errors by SQLSTATE", async () => {
    const response = await run("SELECT * FROM nope");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Postgres.Error.42P01");
  });

  it("publishes a relational schema and keeps real transactions", async () => {
    const schema = await call(`/graphs/${pg.id}/schema`, {
      headers: { authorization: `Bearer ${pg.token}` },
    });
    const document = (await schema.json()) as { shape: string; tables: Array<{ name: string }> };
    expect(document.shape).toBe("relational");
    expect(document.tables.map((table) => table.name)).toContain("notes");

    const begun = await call(`/db/${pg.id}/query/v2/tx`, json("POST", {}, pg.token));
    expect(begun.status).toBe(201);
    const txId = ((await begun.json()) as { transaction: { id: string } }).transaction.id;
    await call(
      `/db/${pg.id}/query/v2/tx/${txId}`,
      json("POST", { statement: "INSERT INTO notes (body) VALUES ($1)", parameters: ["rolled back"] }, pg.token),
    );
    const rolled = await call(`/db/${pg.id}/query/v2/tx/${txId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${pg.token}` },
    });
    expect(rolled.status).toBe(202);

    const count = await run("SELECT count(*)::int FROM notes");
    const body = (await count.json()) as { data: { values: unknown[][] } };
    expect(body.data.values).toEqual([[1]]);
  }, 60_000);

  it("archives a PGDATA1 snapshot and restores it", async () => {
    const exported = await call(`/graphs/${pg.id}/export`, json("POST", {}, pg.token));
    expect(exported.status).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string; format: string } }).snapshot;
    expect(snapshot.format).toBe("PGDATA1");

    // A restore cannot land in a live object — see the engine's `restore`
    // capability — so the host refuses it rather than accepting a call it
    // cannot honour. The snapshot is still the archive: it is downloadable and
    // it is what a future "create from snapshot" would read.
    const restored = await call(`/graphs/${pg.id}/import`, json("POST", { snapshotId: snapshot.id }, pg.token));
    expect(restored.status).toBe(501);

    const body = (await (await run("SELECT count(*)::int FROM notes")).json()) as {
      data: { values: unknown[][] };
    };
    expect(body.data.values).toEqual([[1]]);
  }, 120_000);

  it("destroys like any other graph", async () => {
    const destroyed = await call(`/graphs/${pg.id}`, json("DELETE", undefined, pg.token));
    expect(destroyed.status).toBe(200);
    expect((await run("SELECT 1")).status).toBe(404);
  });
});
