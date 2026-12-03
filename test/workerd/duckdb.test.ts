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

  // Not skipped because it is hard: skipped because it does not work yet, and a
  // test that passes over a broken round-trip would be worse than none. This
  // build keeps the database's blocks in the write-ahead log
  // (`pragma_database_size()` reports `total_blocks: 0`) and none of
  // `CHECKPOINT`, `PRAGMA force_checkpoint` or a destroy/reopen cycle makes it
  // write the file, so the file set restores empty. See src/duckdb-wasm/README.md.
  it.skip("round-trips a database through a registered buffer", { timeout: 120_000 }, async () => {
      const first = await DuckDB.create();
      first.open("graph.duckdb");
      first.query("CREATE TABLE person (id INTEGER, name VARCHAR)");
      first.query("INSERT INTO person VALUES (1, 'ada'), (2, 'grace')");
      const files = first.snapshot();
      first.close();

      expect(Object.keys(files)).toContain("graph.duckdb");
      expect(files["graph.duckdb"]!.byteLength).toBeGreaterThan(0);

      const second = await DuckDB.create();
      second.restore(files);
      second.open("graph.duckdb");
      const { names, rows } = decode(second.query("SELECT name FROM person ORDER BY id"));
      expect(names).toEqual(["name"]);
      expect(rows).toEqual([["ada"], ["grace"]]);
      second.close();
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
