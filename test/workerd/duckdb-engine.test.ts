/**
 * The fourth engine, end to end inside workerd — and the only one that can
 * quack.
 *
 * Two halves. The first is the ordinary contract every engine has to satisfy:
 * statements, parameters, schema, snapshots, the wire. The second is the thing
 * DuckDB alone can do here: mount another graph's snapshot and join across both
 * in one statement. The host does the fetching, so the test is also a test of
 * the rule that egress is the host's.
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
let duck: Graph;

const call = (path: string, init: RequestInit = {}): Promise<Response> =>
  SELF.fetch(`https://durelate.test${path}`, init);

const sql = (
  graph: Graph,
  statement: string,
  params?: unknown[],
): Promise<Response> =>
  call(
    `/db/${graph.id}/query/v2`,
    jsonRequest("POST", { statement, ...(params ? { parameters: params } : {}) }, graph.token),
  );

const data = async (response: Response): Promise<{ fields: string[]; values: unknown[][] }> => {
  const body = (await response.json()) as { data?: { fields: string[]; values: unknown[][] } };
  return body.data ?? { fields: [], values: [] };
};

const createGraph = async (name: string): Promise<Graph> => {
  const minted = await call("/graphs", jsonRequest("POST", { name, engine: "duckdb" }, tenantKey));
  expect(minted.status).toBe(201);
  const graph = (await minted.json()) as Graph;
  expect(graph.engine).toBe("duckdb");
  return graph;
};

beforeAll(async () => {
  const created = await call("/tenants", jsonRequest("POST", { name: "ducks" }, OPERATOR));
  expect(created.status).toBe(201);
  tenantKey = ((await created.json()) as { key: string }).key;
  duck = await createGraph("lake");
});

describe("a duckdb graph", () => {
  it("runs DDL, DML and SELECT with bound positional parameters", async () => {
    expect((await sql(duck, "CREATE TABLE person (id INTEGER, name VARCHAR)")).status).toBe(200);
    expect((await sql(duck, "INSERT INTO person VALUES (?, ?)", [1, "ada"])).status).toBe(200);
    expect((await sql(duck, "INSERT INTO person VALUES (?, ?)", [2, "grace"])).status).toBe(200);

    const selected = await sql(duck, "SELECT id, name FROM person ORDER BY id");
    expect(selected.status).toBe(200);
    expect(await data(selected)).toEqual({
      fields: ["id", "name"],
      values: [
        [1, "ada"],
        [2, "grace"],
      ],
    });
  });

  it("binds a string that would have ended a literal if it were pasted in", async () => {
    // The point of preparing rather than interpolating: this value is a
    // parameter, so it cannot become SQL.
    const hostile = "x'); DROP TABLE person; --";
    const inserted = await sql(duck, "INSERT INTO person VALUES (?, ?)", [3, hostile]);
    expect(inserted.status).toBe(200);

    const rows = await data(await sql(duck, "SELECT name FROM person WHERE id = ?", [3]));
    expect(rows.values).toEqual([[hostile]]);

    // The table is still there.
    const count = await data(await sql(duck, "SELECT COUNT(*) AS n FROM person"));
    expect(count.values).toEqual([[3]]);
  });

  it("reports the engine and dialect on /info", async () => {
    const info = (await (await call(`/graphs/${duck.id}`, jsonRequest("GET", undefined, duck.token))).json()) as {
      engine: { kind: string; dialect: string; snapshotFormat: string; attach: boolean };
    };
    expect(info.engine.kind).toBe("duckdb");
    expect(info.engine.dialect).toBe("duckdb");
    expect(info.engine.snapshotFormat).toBe("DUCKDB1");
    expect(info.engine.attach).toBe(true);
  });

  it("refuses a dialect the graph does not speak", async () => {
    const response = await call(
      `/db/${duck.id}/query/v2`,
      jsonRequest("POST", { statement: "SELECT 1", dialect: "cypher" }, duck.token),
    );
    expect(response.status).toBe(400);
    expect(((await response.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe(
      "Neo.ClientError.Request.Invalid",
    );
  });

  it("classifies the engine's failures", async () => {
    const missing = await sql(duck, "SELECT * FROM nowhere");
    expect(missing.status).toBe(400);
    const body = (await missing.json()) as { errors: Array<{ code: string; message: string }> };
    expect(body.errors[0]!.code).toBe("DuckDB.Catalog.Invalid");
    expect(body.errors[0]!.message).toContain("nowhere");
  });

  it("publishes a relational schema document with a content hash", async () => {
    const response = await call(`/graphs/${duck.id}/schema`, {
      headers: { authorization: `Bearer ${duck.token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-durelate-schema-version")).toMatch(/^[0-9a-f]{64}$/);
    const document = (await response.json()) as {
      shape: string;
      engine: { name: string; version: string };
      tables: Array<{ name: string; columns: Array<{ name: string; type: string }> }>;
    };
    expect(document.shape).toBe("relational");
    expect(document.engine.name).toBe("duckdb");
    expect(document.engine.version).toMatch(/^v\d+\.\d+\.\d+/);
    const person = document.tables.find((table) => table.name === "person");
    expect(person?.columns.map((column) => column.name)).toEqual(["id", "name"]);
    expect(person?.columns.map((column) => column.type)).toEqual(["INTEGER", "VARCHAR"]);
  });

  it("folds, and a snapshot is one file that restores in place", async () => {
    const folded = await call(`/graphs/${duck.id}/checkpoint`, jsonRequest("POST", {}, duck.token));
    expect(folded.status).toBe(200);
    const foldBody = (await folded.json()) as { after: number };
    expect(foldBody.after).toBeGreaterThan(0);

    // Export archives a `DUCKDB1` image in D1 — a format the host never parses,
    // which is what lets an engine be a plug-in rather than a migration.
    const exported = await call(`/graphs/${duck.id}/export`, jsonRequest("POST", {}, duck.token));
    expect(exported.status).toBe(201);
    const { snapshot } = (await exported.json()) as {
      snapshot: { id: string; format: string; bytes: number };
    };
    expect(snapshot.format).toBe("DUCKDB1");
    expect(snapshot.bytes).toBeGreaterThan(0);

    const download = await call(`/graphs/${duck.id}/snapshots/${snapshot.id}`, {
      headers: { authorization: `Bearer ${duck.token}` },
    });
    expect(download.status).toBe(200);
    const image = new Uint8Array(await download.arrayBuffer());
    expect(new TextDecoder().decode(image.subarray(0, 8))).toBe("DUCKDB1\u0000");

    // Change the data, then put the image back: an in-place restore, which is
    // the thing PGlite cannot do and answers `501` for.
    expect((await sql(duck, "DELETE FROM person")).status).toBe(200);
    expect((await data(await sql(duck, "SELECT COUNT(*) AS n FROM person"))).values).toEqual([[0]]);

    const restored = await call(
      `/graphs/${duck.id}/import`,
      jsonRequest("POST", { snapshotId: snapshot.id }, duck.token),
    );
    expect(restored.status).toBe(200);

    expect((await data(await sql(duck, "SELECT COUNT(*) AS n FROM person"))).values).toEqual([[3]]);
  });
});

describe("isolation between two duckdb graphs", () => {
  it("gives each module its own filesystem, so neither can read the other's bytes", async () => {
    // The regression this guards: `globalThis.DUCKDB_RUNTIME` is one slot, so a
    // runtime closed over a single module's `Files` makes the last module
    // created in an isolate serve every earlier one's file calls. Two graphs
    // then share one image — the second graph's snapshot is the first graph's
    // database, which is a confidentiality failure that needs no attacker.
    const alpha = await createGraph("alpha-lake");
    const beta = await createGraph("beta-lake");

    expect((await sql(alpha, "CREATE TABLE alpha_table (n INTEGER)")).status).toBe(200);
    expect((await sql(alpha, "INSERT INTO alpha_table VALUES (1)")).status).toBe(200);
    expect((await sql(beta, "CREATE TABLE beta_table (n INTEGER)")).status).toBe(200);
    expect((await sql(beta, "INSERT INTO beta_table VALUES (2), (3), (4)")).status).toBe(200);

    // Interleave, so a shared image would show the other graph's table.
    expect((await sql(alpha, "INSERT INTO alpha_table VALUES (5)")).status).toBe(200);

    const alphaTables = await data(await sql(alpha, "SELECT table_name FROM duckdb_tables() ORDER BY table_name"));
    expect(alphaTables.values).toEqual([["alpha_table"]]);

    const betaTables = await data(await sql(beta, "SELECT table_name FROM duckdb_tables() ORDER BY table_name"));
    expect(betaTables.values).toEqual([["beta_table"]]);

    expect((await data(await sql(alpha, "SELECT COUNT(*) AS n FROM alpha_table"))).values).toEqual([[2]]);
    expect((await data(await sql(beta, "SELECT COUNT(*) AS n FROM beta_table"))).values).toEqual([[3]]);

    // Each export must be that graph's own database, not a shared one: two
    // different databases cannot have the same length by accident here.
    const exportOf = async (graph: Graph): Promise<Uint8Array> => {
      const response = await call(`/graphs/${graph.id}/export`, jsonRequest("POST", {}, graph.token));
      expect(response.status).toBe(201);
      const { snapshot } = (await response.json()) as { snapshot: { id: string } };
      const download = await call(`/graphs/${graph.id}/snapshots/${snapshot.id}`, {
        headers: { authorization: `Bearer ${graph.token}` },
      });
      return new Uint8Array(await download.arrayBuffer());
    };

    const alphaImage = await exportOf(alpha);
    const betaImage = await exportOf(beta);
    expect(alphaImage.byteLength).toBeGreaterThan(0);
    expect(betaImage.byteLength).toBeGreaterThan(0);

    // A length check would pass by accident — DuckDB preallocates to the same
    // size for small databases. The catalog holds table names verbatim, so
    // looking for them in the bytes is the check that means something.
    const holds = (image: Uint8Array, needle: string): boolean => {
      const pattern = new TextEncoder().encode(needle);
      outer: for (let i = 0; i + pattern.length <= image.length; i += 1) {
        for (let j = 0; j < pattern.length; j += 1) {
          if (image[i + j] !== pattern[j]) continue outer;
        }
        return true;
      }
      return false;
    };
    expect(holds(alphaImage, "alpha_table")).toBe(true);
    expect(holds(alphaImage, "beta_table")).toBe(false);
    expect(holds(betaImage, "beta_table")).toBe(true);
    expect(holds(betaImage, "alpha_table")).toBe(false);
  });
});

describe("two duckdb graphs", () => {
  it("quack: one mounts the other's snapshot and joins across both", async () => {
    const local = await createGraph("local-lake");
    const remote = await createGraph("remote-lake");

    // The remote duck has a table of its own.
    expect((await sql(remote, "CREATE TABLE city (name VARCHAR, country VARCHAR)")).status).toBe(200);
    expect((await sql(remote, "INSERT INTO city VALUES ('Lisbon', 'PT'), ('Porto', 'PT')")).status).toBe(200);

    // The local duck has a table too, so the join is not a trivial one.
    expect((await sql(local, "CREATE TABLE population (city VARCHAR, people INTEGER)")).status).toBe(200);
    expect((await sql(local, "INSERT INTO population VALUES ('Lisbon', 545000), ('Porto', 231800)")).status).toBe(200);

    // A read token for the remote, which is all a mount should need.
    const minted = await call(
      `/graphs/${remote.id}/tokens`,
      jsonRequest("POST", { mode: "read", name: "peer" }, remote.token),
    );
    expect(minted.status).toBe(201);
    const peerToken = ((await minted.json()) as { token: string }).token;

    // The host fetches the peer's snapshot; the engine only ever sees bytes.
    const attached = await call(
      `/graphs/${local.id}/attach`,
      jsonRequest("POST", { peer: remote.id, token: peerToken, as: "peer" }, local.token),
    );
    expect(attached.status).toBe(200);
    const attachBody = (await attached.json()) as { attached: string; tables: string[]; bytes: number };
    expect(attachBody.attached).toBe("peer");
    expect(attachBody.tables).toEqual(["city"]);
    expect(attachBody.bytes).toBeGreaterThan(0);

    const joined = await sql(
      local,
      `SELECT c.name, c.country, p.people
       FROM peer.city AS c JOIN population AS p ON p.city = c.name
       ORDER BY p.people DESC`,
    );
    expect(joined.status).toBe(200);
    expect(await data(joined)).toEqual({
      fields: ["name", "country", "people"],
      values: [
        ["Lisbon", "PT", 545000],
        ["Porto", "PT", 231800],
      ],
    });

    // The mount is read-only, so writing through it is refused rather than
    // silently going somewhere else.
    const write = await sql(local, "INSERT INTO peer.city VALUES ('Braga', 'PT')");
    expect(write.status).toBe(400);

    const listed = (await (
      await call(`/graphs/${local.id}/attach`, jsonRequest("GET", undefined, local.token))
    ).json()) as { attached: string[] };
    expect(listed.attached).toEqual(["peer"]);

    const detached = await call(`/graphs/${local.id}/attach/peer`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${local.token}` },
    });
    expect(detached.status).toBe(200);

    const after = await sql(local, "SELECT * FROM peer.city");
    expect(after.status).toBe(400);
  });

  it("writes to each other: mount writable, insert, flush, and the owner sees it", async () => {
    const one = await createGraph("write-one");
    const two = await createGraph("write-two");

    expect((await sql(one, "CREATE TABLE city (name VARCHAR, people INTEGER)")).status).toBe(200);
    expect((await sql(one, "INSERT INTO city VALUES ('Lisbon', 545000)")).status).toBe(200);
    expect((await sql(two, "CREATE TABLE note (text VARCHAR)")).status).toBe(200);

    // `two` mounts `one` writable, using `one`'s owner credential: writing into
    // another database is an owner-level act on both sides.
    const mounted = await call(
      `/graphs/${two.id}/attach`,
      jsonRequest("POST", { peer: one.id, token: one.token, as: "one", writable: true }, two.token),
    );
    expect(mounted.status).toBe(200);
    const mountBody = (await mounted.json()) as { writable: boolean; tables: string[] };
    expect(mountBody.writable).toBe(true);
    expect(mountBody.tables).toEqual(["city"]);

    // A write through the mount lands in this object's copy of the peer file.
    expect((await sql(two, "INSERT INTO one.city VALUES ('Porto', 231800)")).status).toBe(200);
    expect((await data(await sql(two, "SELECT COUNT(*) AS n FROM one.city"))).values).toEqual([[2]]);

    // The peer has not seen it yet — the copy is local until it is flushed.
    expect((await data(await sql(one, "SELECT COUNT(*) AS n FROM city"))).values).toEqual([[1]]);

    const flushed = await call(
      `/graphs/${two.id}/attach/one/flush`,
      jsonRequest("POST", { token: one.token }, two.token),
    );
    expect(flushed.status).toBe(200);

    // And now it has.
    const afterFlush = await sql(one, "SELECT name FROM city ORDER BY name");
    expect(afterFlush.status).toBe(200);
    expect((await data(afterFlush)).values).toEqual([
      ["Lisbon"],
      ["Porto"],
    ]);

    // The other direction, so the proof is not one-way.
    const back = await call(
      `/graphs/${one.id}/attach`,
      jsonRequest("POST", { peer: two.id, token: two.token, as: "two", writable: true }, one.token),
    );
    expect(back.status).toBe(200);
    expect((await sql(one, "INSERT INTO two.note VALUES ('quack')")).status).toBe(200);
    const flushedBack = await call(
      `/graphs/${one.id}/attach/two/flush`,
      jsonRequest("POST", { token: two.token }, one.token),
    );
    expect(flushedBack.status).toBe(200);
    const note = await sql(two, "SELECT text FROM note");
    expect(note.status).toBe(200);
    expect((await data(note)).values).toEqual([["quack"]]);
  });

  it("refuses a write-back that would overwrite work done since the mount", async () => {
    const owner = await createGraph("cas-owner");
    const writer = await createGraph("cas-writer");

    expect((await sql(owner, "CREATE TABLE item (n INTEGER)")).status).toBe(200);
    expect((await sql(owner, "INSERT INTO item VALUES (1)")).status).toBe(200);

    const mounted = await call(
      `/graphs/${writer.id}/attach`,
      jsonRequest("POST", { peer: owner.id, token: owner.token, as: "owner", writable: true }, writer.token),
    );
    expect(mounted.status).toBe(200);
    expect((await sql(writer, "INSERT INTO owner.item VALUES (2)")).status).toBe(200);

    // The owner moves on while the mount is still open.
    expect((await sql(owner, "INSERT INTO item VALUES (3)")).status).toBe(200);

    const flushed = await call(
      `/graphs/${writer.id}/attach/owner/flush`,
      jsonRequest("POST", { token: owner.token }, writer.token),
    );
    expect(flushed.status).toBe(409);

    // Nothing was lost: the owner still has exactly what it had.
    expect((await data(await sql(owner, "SELECT n FROM item ORDER BY n"))).values).toEqual([[1], [3]]);
  });

  it("refuses to write back through a read-only mount", async () => {
    const host = await createGraph("ro-host");
    const guest = await createGraph("ro-guest");
    expect((await sql(host, "CREATE TABLE thing (n INTEGER)")).status).toBe(200);

    const readToken = (await (
      await call(`/graphs/${host.id}/tokens`, jsonRequest("POST", { mode: "read" }, host.token))
    ).json()) as { token: string };

    const mounted = await call(
      `/graphs/${guest.id}/attach`,
      jsonRequest("POST", { peer: host.id, token: readToken.token, as: "host" }, guest.token),
    );
    expect(mounted.status).toBe(200);
    expect(((await mounted.json()) as { writable: boolean }).writable).toBe(false);

    const write = await sql(guest, "INSERT INTO host.thing VALUES (1)");
    expect(write.status).toBe(400);
    const body = (await write.json()) as { errors: Array<{ code: string }> };
    expect(body.errors[0]!.code).toBe("DuckDB.Permission.ReadOnly");

    const flushed = await call(
      `/graphs/${guest.id}/attach/host/flush`,
      jsonRequest("POST", { token: host.token }, guest.token),
    );
    expect(flushed.status).toBe(400);
  });

  it("refuses a mount from an engine that has no ATTACH", async () => {
    const plain = await call("/graphs", jsonRequest("POST", { name: "plain", engine: "sqlite" }, tenantKey));
    const sqlite = (await plain.json()) as Graph;

    const refused = await call(
      `/graphs/${sqlite.id}/attach`,
      jsonRequest("POST", { peer: duck.id, token: duck.token }, sqlite.token),
    );
    expect(refused.status).toBe(501);
  });

  it("refuses an alias that is not a SQL identifier instead of rewriting it", async () => {
    const peer = await createGraph("alias-peer");
    const refused = await call(
      `/graphs/${duck.id}/attach`,
      jsonRequest("POST", { peer: peer.id, token: peer.token, as: "not-an-alias" }, duck.token),
    );
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("SQL identifier");
  });

  it("refuses to mount itself, which would deadlock its own queue", async () => {
    const refused = await call(
      `/graphs/${duck.id}/attach`,
      jsonRequest("POST", { peer: duck.id, token: duck.token, as: "self" }, duck.token),
    );
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { errors: Array<{ message: string }> };
    expect(body.errors[0]!.message).toContain("cannot mount itself");
  });

  it("refuses a mount without a credential for the peer", async () => {
    const refused = await call(
      `/graphs/${duck.id}/attach`,
      jsonRequest("POST", { peer: duck.id }, duck.token),
    );
    expect(refused.status).toBe(400);
  });
});
