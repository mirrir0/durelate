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

      expect(Object.keys(files)).toContain("graph.duckdb");
      // A checkpointed snapshot has nothing left in the log, which is what makes
      // the file set self-contained.
      expect(files["graph.duckdb.wal"]?.byteLength ?? 0).toBeLessThan(512);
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
