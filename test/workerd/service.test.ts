/**
 * The service, end to end inside workerd.
 *
 * Real Durable Object SQLite, the real vendored wasm, the real Worker routing
 * and the real D1/R2 emulation. Every assertion goes through the public wire,
 * so a change that only passes because a test reached into internals cannot
 * hide here.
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
}

let tenantKey = "";
let graph: Graph;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch(`https://durelate.test${path}`, init);
}

async function statementFor(
  id: string,
  token: string,
  cypher: string,
  options: { params?: Record<string, unknown>; maxExecutionTime?: number } = {},
): Promise<Response> {
  return call(
    `/db/${id}/query/v2`,
    jsonRequest(
      "POST",
      {
        statement: cypher,
        ...(options.params ? { parameters: options.params } : {}),
        ...(options.maxExecutionTime ? { maxExecutionTime: options.maxExecutionTime } : {}),
      },
      token,
    ),
  );
}

const statement = (
  token: string,
  cypher: string,
  options: { params?: Record<string, unknown>; maxExecutionTime?: number } = {},
): Promise<Response> => statementFor(graph.id, token, cypher, options);

const rows = async (response: Response): Promise<unknown[][]> => {
  const body = (await response.json()) as { data?: { values: unknown[][] } };
  return body.data?.values ?? [];
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "acme" }, OPERATOR));
  expect(created.status).toBe(201);
  tenantKey = ((await created.json()) as { key: string }).key;

  const minted = await call("/graphs", jsonRequest("POST", { name: "social" }, tenantKey));
  expect(minted.status).toBe(201);
  graph = (await minted.json()) as Graph;
  expect(graph.id).toMatch(/^g_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(graph.token).toMatch(/^ok_[0-9a-f]{64}$/);
});

describe("the wire", () => {
  it("answers discovery and the contract without credentials", async () => {
    const discovery = await call("/");
    expect(discovery.status).toBe(200);
    const body = (await discovery.json()) as { query: string; durelate: { wire_version: string } };
    expect(body.query).toContain("/db/{databaseName}/query/v2");
    expect(body.durelate.wire_version).toBe("1");
    expect(discovery.headers.get("x-durelate-version")).toBe("1");

    const openapi = (await (await call("/openapi.json")).json()) as { openapi: string };
    expect(openapi.openapi).toBe("3.1.0");
  });

  it("runs a statement and returns the v2 envelope", async () => {
    const response = await statement(graph.token, "RETURN 1 + 2 AS sum");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { fields: string[]; values: unknown[][] } };
    expect(body.data.fields).toEqual(["sum"]);
    expect(body.data.values).toEqual([[3]]);
  });

  it("carries the engine's own error code and never a raw internal message", async () => {
    const response = await statement(graph.token, "RETURN nope(");
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.SyntaxError");
    expect(body.errors[0]!.message.toLowerCase()).toContain("parse error");
  });

  it("refuses an unauthenticated statement", async () => {
    const response = await call(`/db/${graph.id}/query/v2`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ statement: "RETURN 1" }),
    });
    expect(response.status).toBe(401);
  });
});

describe("identity", () => {
  it("renames without moving storage", async () => {
    const renamed = await call(
      `/graphs/${graph.id}`,
      jsonRequest("PATCH", { name: "social-v2" }, graph.token),
    );
    expect(renamed.status).toBe(200);
    // The id still answers, and the data is still there.
    expect(await rows(await statement(graph.token, "RETURN 1 AS n"))).toEqual([[1]]);
  });

  it("keeps names unique per tenant", async () => {
    const minted = await call("/graphs", jsonRequest("POST", { name: "social-v2" }, tenantKey));
    expect(minted.status).toBe(409);
  });

  it("mints a read-only data token that cannot write", async () => {
    const minted = await call(
      `/graphs/${graph.id}/tokens`,
      jsonRequest("POST", { mode: "read" }, graph.token),
    );
    expect(minted.status).toBe(201);
    const data = (await minted.json()) as { id: string; token: string; mode: string };
    expect(data.token).toMatch(/^dk_[0-9a-f]{8}_[0-9a-f]{64}$/);

    const write = await statement(data.token, "CREATE (:Forbidden)");
    expect(write.status).toBe(400);
    const body = (await write.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.AccessMode");

    expect((await statement(data.token, "RETURN 1 AS n")).status).toBe(200);

    const revoked = await call(
      `/graphs/${graph.id}/tokens/${data.id}`,
      jsonRequest("DELETE", undefined, graph.token),
    );
    expect(revoked.status).toBe(200);
    expect((await statement(data.token, "RETURN 1 AS n")).status).toBe(401);
  });

  it("keeps a data token's caps narrower than the operator's", async () => {
    const minted = await call(
      `/graphs/${graph.id}/tokens`,
      jsonRequest("POST", { mode: "read", maxRows: 5 }, graph.token),
    );
    const data = (await minted.json()) as { id: string; token: string };

    const wide = await statement(data.token, "UNWIND range(1, 20) AS i RETURN i");
    expect(wide.status).toBe(400);
    const body = (await wide.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.ResultLimitExceeded");
    expect(body.errors[0]!.message).toContain("limit of 5");

    await call(
      `/graphs/${graph.id}/tokens/${data.id}`,
      jsonRequest("DELETE", undefined, graph.token),
    );
  });
});

describe("schema", () => {
  it("publishes element types with their implied labels, and a stable version", async () => {
    expect(
      (
        await statement(
          graph.token,
          "CREATE (:Person:Resident {name: 'Ada'})-[:FOLLOWS {since: 2020}]->(:Person:Resident {name: 'Grace'})",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await statement(
          graph.token,
          `ALTER CURRENT GRAPH TYPE SET {
             (:\`Person\` => :\`Resident\` {\`name\` :: STRING NOT NULL}),
             (:\`Person\` =>)-[:\`FOLLOWS\` => {\`since\` :: INTEGER}]->(:\`Person\` =>)
           }`,
        )
      ).status,
    ).toBe(200);

    const first = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(first.status).toBe(200);
    const version = first.headers.get("x-durelate-schema-version");
    expect(version).toMatch(/^[0-9a-f]{64}$/);

    const document = (await first.json()) as {
      element_types: {
        nodes: Array<{
          identifying_label: string;
          labels: string[];
          properties: unknown[];
          declared: boolean;
        }>;
        relationships: Array<{ type: string; source: string[]; target: string[]; declared: boolean }>;
      };
      graph_type: { parsed: boolean };
      ontology: string | null;
    };

    expect(document.graph_type.parsed).toBe(true);
    const person = document.element_types.nodes.find((node) => node.identifying_label === "Person");
    expect(person?.labels).toEqual(["Person", "Resident"]);
    expect(person?.properties).toEqual([{ key: "name", type: "STRING", required: true }]);
    expect(person?.declared).toBe(true);
    const follows = document.element_types.relationships.find((rel) => rel.type === "FOLLOWS");
    expect(follows?.source).toEqual(["nt:Person"]);
    expect(follows?.target).toEqual(["nt:Person"]);
    expect(follows?.declared).toBe(true);

    // A write that does not change the schema must not change the version:
    // same labels, same property keys, same constraints. (A *new* label would
    // be a schema change and does move the version.)
    await statement(graph.token, "CREATE (:Person:Resident {name: 'Zara'})");
    const second = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(second.headers.get("x-durelate-schema-version")).toBe(version);

    // A label the graph type does not declare is still published, with nothing
    // guessed about its shape.
    await statement(graph.token, "CREATE (:Loose {x: 1})");
    const loose = (await (
      await call(`/graphs/${graph.id}/schema`, { headers: { authorization: `Bearer ${graph.token}` } })
    ).json()) as { element_types: { nodes: Array<{ id: string; declared: boolean; properties: unknown[] }> } };
    const looseType = loose.element_types.nodes.find((node) => node.id === "nt:Loose");
    expect(looseType?.declared).toBe(false);
    expect(looseType?.properties).toEqual([]);

    const counted = (await (
      await call(`/graphs/${graph.id}/schema?counts=true`, {
        headers: { authorization: `Bearer ${graph.token}` },
      })
    ).json()) as { counts: Record<string, number> };
    expect(counted.counts["nt:Person"]).toBe(3);
  });

  it("is reachable with a data token", async () => {
    const minted = await call(
      `/graphs/${graph.id}/tokens`,
      jsonRequest("POST", { mode: "read" }, graph.token),
    );
    const data = (await minted.json()) as { id: string; token: string };
    const response = await call(`/graphs/${graph.id}/schema`, {
      headers: { authorization: `Bearer ${data.token}` },
    });
    expect(response.status).toBe(200);
    await call(
      `/graphs/${graph.id}/tokens/${data.id}`,
      jsonRequest("DELETE", undefined, graph.token),
    );
  });
});

describe("transactions", () => {
  const begin = async (token: string, accessMode?: string) => {
    const response = await call(
      `/db/${graph.id}/query/v2/tx`,
      jsonRequest("POST", accessMode ? { accessMode } : {}, token),
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { transaction: { id: string } }).transaction.id;
  };

  const run = (token: string, id: string, cypher: string) =>
    call(`/db/${graph.id}/query/v2/tx/${id}`, jsonRequest("POST", { statement: cypher }, token));

  it("commits and rolls back", async () => {
    const id = await begin(graph.token);
    expect((await run(graph.token, id, "CREATE (:TxKeep)")).status).toBe(200);
    expect((await call(`/db/${graph.id}/query/v2/tx/${id}/commit`, jsonRequest("POST", {}, graph.token))).status).toBe(200);
    expect(await rows(await statement(graph.token, "MATCH (n:TxKeep) RETURN count(n) AS c"))).toEqual([[1]]);

    const rolled = await begin(graph.token);
    expect((await run(graph.token, rolled, "CREATE (:TxDrop)")).status).toBe(200);
    expect(
      (await call(`/db/${graph.id}/query/v2/tx/${rolled}`, { method: "DELETE", headers: { authorization: `Bearer ${graph.token}` } })).status,
    ).toBe(202);
    expect(await rows(await statement(graph.token, "MATCH (n:TxDrop) RETURN count(n) AS c"))).toEqual([[0]]);
  });

  it("refuses writes in a READ transaction and stays open to roll back", async () => {
    const id = await begin(graph.token, "READ");
    const write = await run(graph.token, id, "CREATE (:Nope)");
    expect(write.status).toBe(400);
    const body = (await write.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.AccessMode");
    expect(
      (await call(`/db/${graph.id}/query/v2/tx/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${graph.token}` } })).status,
    ).toBe(202);
  });

  it("answers an unknown transaction with 404", async () => {
    const response = await run(graph.token, "tx-9999", "RETURN 1");
    expect(response.status).toBe(404);
  });
});

describe("caps and timeouts", () => {
  it("times a runaway statement out with the engine's typed code", async () => {
    const response = await statement(
      graph.token,
      "UNWIND range(1, 50000000) AS i WITH i WHERE i % 7 = 0 RETURN count(*) AS c",
      { maxExecutionTime: 50 },
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toContain("TransactionTimedOut");
  });

  it("refuses a body over the limit", async () => {
    const response = await call(
      `/graphs/${graph.id}/query`,
      jsonRequest("POST", { cypher: "RETURN 1", params: { big: "x".repeat(1_100_000) } }, graph.token),
    );
    expect(response.status).toBe(413);
  });
});

describe("snapshots", () => {
  it("round-trips an export and an import, archiving the pre-image", async () => {
    await statement(graph.token, "CREATE (:SnapshotMe {v: 1})");
    const exported = await call(`/graphs/${graph.id}/export`, jsonRequest("POST", {}, graph.token));
    expect(exported.status).toBe(201);
    const snapshot = ((await exported.json()) as { snapshot: { id: string } }).snapshot;

    await statement(graph.token, "CREATE (:AfterExport)");
    expect(await rows(await statement(graph.token, "MATCH (n:AfterExport) RETURN count(n) AS c"))).toEqual([[1]]);

    const imported = await call(
      `/graphs/${graph.id}/import`,
      jsonRequest("POST", { snapshotId: snapshot.id }, graph.token),
    );
    expect(imported.status).toBe(200);
    const result = (await imported.json()) as { preImage: string | null };
    expect(result.preImage).toMatch(/^s_/);

    expect(await rows(await statement(graph.token, "MATCH (n:AfterExport) RETURN count(n) AS c"))).toEqual([[0]]);
    expect(await rows(await statement(graph.token, "MATCH (n:SnapshotMe) RETURN count(n) AS c"))).toEqual([[1]]);

    const history = (await (
      await call(`/graphs/${graph.id}/snapshots`, { headers: { authorization: `Bearer ${graph.token}` } })
    ).json()) as { snapshots: Array<{ id: string; kind: string }> };
    expect(history.snapshots.some((entry) => entry.kind === "pre-import")).toBe(true);
  });

  it("folds the WAL and reports the bytes", async () => {
    const response = await call(`/graphs/${graph.id}/checkpoint`, jsonRequest("POST", {}, graph.token));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { before: number; after: number; folded: number };
    expect(body.folded).toBeGreaterThanOrEqual(0);
  });
});

describe("audit", () => {
  it("records the statement's head and a hash, never the parameter values", async () => {
    await statement(graph.token, "RETURN $secret AS s", { params: { secret: "hunter2-should-not-be-stored" } });
    const response = await call(`/graphs/${graph.id}/audit`, {
      headers: { authorization: `Bearer ${graph.token}` },
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("hunter2-should-not-be-stored");
    const body = JSON.parse(text) as {
      entries: Array<{ statement: string; hash: string; principal: string; mode: string }>;
    };
    expect(body.entries.length).toBeGreaterThan(0);
    expect(body.entries[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.entries.some((entry) => entry.statement.includes("$secret"))).toBe(true);
  });
});

describe("destruction", () => {
  it("archives before destroying, then forgets the graph", async () => {
    const minted = await call("/graphs", jsonRequest("POST", { name: "doomed" }, tenantKey));
    const doomed = (await minted.json()) as Graph;
    await statementFor(doomed.id, doomed.token, "CREATE (:Doomed)");

    const destroyed = await call(`/graphs/${doomed.id}`, jsonRequest("DELETE", undefined, doomed.token));
    expect(destroyed.status).toBe(200);
    const body = (await destroyed.json()) as { preImage: string | null };
    expect(body.preImage).toMatch(/^s_/);

    expect((await call(`/db/${doomed.id}/query/v2`, jsonRequest("POST", { statement: "RETURN 1" }, doomed.token))).status).toBe(404);
  });
});
