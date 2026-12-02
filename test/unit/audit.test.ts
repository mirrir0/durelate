import { describe, expect, it } from "bun:test";
import { STATEMENT_HEAD, statementHash, statementHead } from "../../src/audit.ts";

describe("statementHead", () => {
  it("collapses whitespace", () => {
    expect(statementHead("MATCH  (n)\n  RETURN n")).toBe("MATCH (n) RETURN n");
  });

  it("truncates with a marker at the ring's budget", () => {
    const head = statementHead("x".repeat(STATEMENT_HEAD + 50));
    expect(head.length).toBe(STATEMENT_HEAD + 1);
    expect(head.endsWith("…")).toBe(true);
  });
});

describe("statementHash", () => {
  it("is stable across parameter key order", async () => {
    const a = await statementHash("RETURN $a, $b", { a: 1, b: 2 });
    const b = await statementHash("RETURN $a, $b", { b: 2, a: 1 });
    expect(a).toBe(b);
  });

  it("changes with the statement and with the values", async () => {
    const base = await statementHash("RETURN $a", { a: 1 });
    expect(await statementHash("RETURN $b", { a: 1 })).not.toBe(base);
    expect(await statementHash("RETURN $a", { a: 2 })).not.toBe(base);
  });

  it("is a sha256 hex string", async () => {
    expect(await statementHash("RETURN 1", undefined)).toMatch(/^[0-9a-f]{64}$/);
  });
});
