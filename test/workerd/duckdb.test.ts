/**
 * The DuckDB module, instantiated the way the host does it.
 *
 * This is the test that would have caught the npm package's failure mode: if
 * instantiation needed a Web Worker or a `fetch`, it would hang here rather than
 * fail, so the timeout matters as much as the assertions.
 */

import { describe, expect, it } from "vitest";
import { tableFromIPC } from "apache-arrow";
import { DuckDB, DuckDBError } from "../../src/duckdb-wasm/bindings.ts";

// The remote test needs the network; when it is not there, skip rather than fail
// a suite for a reason that has nothing to do with the code.
const REMOTE_CSV =
  "https://raw.githubusercontent.com/plotly/datasets/master/2011_february_us_airport_traffic.csv";
const REMOTE_PARQUET =
  "https://raw.githubusercontent.com/apache/arrow-testing/master/data/parquet/alltypes-java.parquet";
const online = await (async () => {
  try {
    const response = await fetch(REMOTE_CSV, { method: "HEAD" });
    return response.ok;
  } catch {
    return false;
  }
})();

const decode = (ipc: Uint8Array): { names: string[]; rows: unknown[][] } => {
  if (ipc.byteLength === 0) return { names: [], rows: [] };
  const table = tableFromIPC(ipc);
  const names = table.schema.fields.map((f) => f.name);
  const rows = [...table].map((row) => names.map((name) => row[name]));
  return { names, rows };
};

describe("duckdb wasm", () => {
  it("instantiates in-thread and answers a query", { timeout: 120_000 }, async () => {
      const db = await DuckDB.create();
      db.open(":memory:");

      expect(db.version).toMatch(/^v\d+\.\d+\.\d+/);

      const { names, rows } = decode(db.query("SELECT 42 AS answer, 'ok' AS word"));
      expect(names).toEqual(["answer", "word"]);
      expect(rows).toEqual([[42, "ok"]]);

      db.close();
  });

  it("round-trips a database through a snapshot", { timeout: 120_000 }, async () => {
      const first = await DuckDB.create();
      first.open("graph.duckdb");
      first.query("CREATE TABLE person (id INTEGER, name VARCHAR)");
      first.query("INSERT INTO person VALUES (1, 'ada'), (2, 'grace')");
      const files = first.snapshot();
      first.close();

      // One file: the checkpoint folded the log into the database, so there is
      // nothing left for the log to hold.
      expect(Object.keys(files)).toEqual(["graph.duckdb"]);
      expect(files["graph.duckdb"]!.byteLength).toBeGreaterThan(12288);

      const second = await DuckDB.create();
      second.restore(files);
      second.open("graph.duckdb");
      const { names, rows } = decode(second.query("SELECT name FROM person ORDER BY id"));
      expect(names).toEqual(["name"]);
      expect(rows).toEqual([["ada"], ["grace"]]);
      second.close();
  });

  it("survives repeated folds", { timeout: 120_000 }, async () => {
    const open = async (files?: Record<string, Uint8Array>) => {
      const db = await DuckDB.create();
      if (files) db.restore(files);
      db.open("graph.duckdb");
      return db;
    };

    const first = await open();
    first.query("CREATE TABLE person (id INTEGER, name VARCHAR)");
    first.query("INSERT INTO person VALUES (1, 'ada')");
    const afterFirst = first.snapshot();
    first.close();

    // Write into the restored database and fold again: a fold that only works
    // on a fresh database is not durability.
    const second = await open(afterFirst);
    second.query("INSERT INTO person VALUES (2, 'grace')");
    const afterSecond = second.snapshot();
    second.close();

    const third = await open(afterSecond);
    const { rows } = decode(third.query("SELECT id, name FROM person ORDER BY id"));
    expect(rows).toEqual([
      [1, "ada"],
      [2, "grace"],
    ]);
    third.close();
  });

  it("attaches another database whose bytes the host supplies", { timeout: 120_000 }, async () => {
    // The only form of ATTACH this build can do: not a URL, but a file the host
    // fetched and handed over. That is enough for cross-graph queries, where the
    // control plane owns egress and DuckDB owns nothing but the bytes.
    const other = await DuckDB.create();
    other.open("other.duckdb");
    other.query("CREATE TABLE planet (name VARCHAR)");
    other.query("INSERT INTO planet VALUES ('mars'), ('venus')");
    const otherFiles = other.snapshot();
    other.close();

    const db = await DuckDB.create();
    db.open("graph.duckdb");
    db.query("CREATE TABLE person (name VARCHAR)");
    db.query("INSERT INTO person VALUES ('ada')");
    db.restore(otherFiles);

    db.query("ATTACH 'other.duckdb' AS other (READ_ONLY)");
    const { names, rows } = decode(
      db.query("SELECT p.name AS person, o.name AS planet FROM person p, other.planet o ORDER BY o.name"),
    );
    expect(names).toEqual(["person", "planet"]);
    expect(rows).toEqual([
      ["ada", "mars"],
      ["ada", "venus"],
    ]);
    db.close();
  });

  it("signs, ranges and pages a remote file", { timeout: 120_000 }, async () => {
    // No AWS credentials here, so the request is served by an injected `fetch`
    // that behaves like S3: HEAD for the size, 206 for a range, and it records
    // what it was asked for. That covers the signer, the chunking and the retry
    // loop without a bucket.
    const body = new Uint8Array(4096).map((_, index) => index % 251);
    const seen: { method: string; range: string | null; authorization: string | null }[] = [];

    const db = await DuckDB.create();
    db.open("graph.duckdb");
    const size = await db.attachRemote("s3://bucket/data.bin", {
      credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret" },
      region: "eu-west-1",
      chunkSize: 1024,
      fetch: (async (_url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seen.push({
          method: init?.method ?? "GET",
          range: headers.get("range"),
          authorization: headers.get("authorization"),
        });
        const range = headers.get("range");
        if (init?.method === "HEAD") {
          return new Response(null, { status: 200, headers: { "content-length": String(body.byteLength) } });
        }
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range ?? "")!;
        return new Response(body.slice(Number(from), Number(to) + 1), {
          status: 206,
          headers: { "content-length": String(Number(to) - Number(from) + 1) },
        });
      }) as typeof fetch,
    });

    expect(size).toBe(4096);
    expect(seen[0]).toMatchObject({ method: "HEAD" });
    expect(seen[0]!.authorization).toContain("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/");
    expect(seen[0]!.authorization).toContain("/eu-west-1/s3/aws4_request");

    // Reading the object through SQL pages it in, chunk by chunk, and every
    // fetch carries a signature — a ranged GET is a different signature from the
    // HEAD, so the ranges below are individually signed.
    const { rows } = decode(
      await db.queryRemote("SELECT octet_length(content) AS n FROM read_blob('s3://bucket/data.bin')"),
    );
    expect(rows).toEqual([[4096n]]);

    const gets = seen.filter((request) => request.method === "GET");
    expect(gets.length).toBeGreaterThan(0);
    for (const request of gets) {
      expect(request.range).toMatch(/^bytes=\d+-\d+$/);
      expect(request.authorization).toContain("AWS4-HMAC-SHA256");
    }
    // The chunking is real: more than one range, each within the chunk size.
    expect(gets.length).toBeGreaterThanOrEqual(2);
    db.close();
  });

  it.skipIf(!online)("pages a parquet file in by range", { timeout: 180_000 }, async () => {
    const db = await DuckDB.create();
    db.open("graph.duckdb");
    // 2 KiB chunks: a 8 KiB parquet file needs several passes, which is the
    // point — the statement is retried as bytes arrive.
    await db.attachRemote(REMOTE_PARQUET, { chunkSize: 2048 });
    const { rows } = decode(await db.queryRemote(`SELECT count(*) AS n FROM read_parquet('${REMOTE_PARQUET}')`));
    expect(rows).toEqual([[2n]]);
    db.close();
  });

  it.skipIf(!online)("reads a remote file the host fetched", { timeout: 180_000 }, async () => {
    // DuckDB's filesystem calls are synchronous and a Durable Object's `fetch`
    // is not. The host fetches, DuckDB reads the bytes as a file, and the
    // database never touches the network — which is also where an ACL goes.
    const db = await DuckDB.create();
    db.open("graph.duckdb");

    expect(await db.prefetch(REMOTE_CSV)).toBeGreaterThan(1000);

    const { names, rows } = decode(db.query(`SELECT count(*) AS n FROM read_csv('${REMOTE_CSV}')`));
    expect(names).toEqual(["n"]);
    // `count(*)` is a BIGINT, and the module is built with 64-bit Arrow output.
    expect(rows).toEqual([[221n]]);

    // Without a prefetch the host has nothing to serve, and says so.
    expect(() => db.query("SELECT * FROM read_csv('https://example.invalid/x.csv')")).toThrow(
      /has not been fetched|HTTP|Could not/i,
    );
    db.close();
  });

  it("reports a SQL error as a message, not a crash", { timeout: 120_000 }, async () => {
      const db = await DuckDB.create();
      db.open(":memory:");
      expect(() => db.query("SELECT * FROM nowhere")).toThrow(DuckDBError);
      expect(() => db.query("SELECT * FROM nowhere")).toThrow(/nowhere/);
      // The engine is still usable afterwards.
      expect(decode(db.query("SELECT 1 AS one")).rows).toEqual([[1]]);
      db.close();
  });
});
