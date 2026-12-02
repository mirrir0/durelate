/**
 * The SQL engine's pure parts: script splitting, read-only classification and
 * error classification. The engine's storage side is covered in workerd, where
 * a real Durable Object SQLite exists.
 */

import { describe, expect, it } from "vitest";
import { classify, hasWriteKeyword, splitStatements } from "../../src/engines/sqlite.ts";

describe("splitStatements", () => {
  it("splits on semicolons outside strings", () => {
    expect(splitStatements("SELECT 1; SELECT 2")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(splitStatements("SELECT 'a;b'; SELECT 2")).toEqual(["SELECT 'a;b'", "SELECT 2"]);
    expect(splitStatements(`SELECT "a;b"`)).toEqual([`SELECT "a;b"`]);
  });

  it("keeps a doubled quote inside a string", () => {
    expect(splitStatements("SELECT 'it''s; fine'")).toEqual(["SELECT 'it''s; fine'"]);
  });

  it("ignores semicolons in comments", () => {
    expect(splitStatements("SELECT 1 -- a; comment\n; SELECT 2")).toEqual([
      "SELECT 1 -- a; comment",
      "SELECT 2",
    ]);
  });

  it("drops empty statements and trailing separators", () => {
    expect(splitStatements("SELECT 1;;")).toEqual(["SELECT 1"]);
    expect(splitStatements("   ")).toEqual([]);
  });
});

describe("hasWriteKeyword", () => {
  it("finds a write that does not start the statement", () => {
    expect(hasWriteKeyword("WITH x AS (SELECT 1) DELETE FROM t")).toBe(true);
    expect(hasWriteKeyword("  /* c */ INSERT INTO t VALUES (1)")).toBe(true);
    expect(hasWriteKeyword("create table t (a int)")).toBe(true);
  });

  it("does not mistake a string or a column name for a write", () => {
    expect(hasWriteKeyword("SELECT 'delete from t' AS note")).toBe(false);
    expect(hasWriteKeyword("SELECT deleted_at FROM t")).toBe(false);
    expect(hasWriteKeyword("SELECT * FROM t -- update later")).toBe(false);
  });

  it("lets reads through", () => {
    expect(hasWriteKeyword("SELECT 1")).toBe(false);
    expect(hasWriteKeyword("WITH a AS (SELECT 1) SELECT * FROM a")).toBe(false);
  });
});

describe("classify", () => {
  it("names the common failures", () => {
    expect(classify("no such table: people").code).toBe("SQLite.Error.NoSuchTable");
    expect(classify("no such column: nope").code).toBe("SQLite.Error.NoSuchColumn");
    expect(classify('near "SELCT": syntax error').code).toBe("SQLite.Error.Syntax");
    expect(classify("UNIQUE constraint failed: people.id").code).toBe("SQLite.Constraint.Unique");
    expect(classify("NOT NULL constraint failed: people.name").code).toBe("SQLite.Constraint.NotNull");
    expect(classify("FOREIGN KEY constraint failed").code).toBe("SQLite.Constraint.ForeignKey");
    expect(classify("database table is locked: SQLITE_LOCKED").code).toBe("SQLite.Error.General");
  });

  it("marks the retryable ones retryable", () => {
    expect(classify("database is locked").retryable).toBe(true);
    expect(classify("interrupted").retryable).toBe(true);
    expect(classify("no such table: t").retryable).toBeUndefined();
  });
});
