import { describe, expect, it } from "bun:test";
import {
  acceptsContentType,
  discovery,
  parseStatement,
  tokenFromAuthorization,
  transactionBlock,
  v2Failure,
  v2Success,
} from "../../src/v2.ts";

const envelope = (overrides: Record<string, unknown> = {}) =>
  ({
    columns: ["name", "age"],
    columnTypes: ["STRING", "INTEGER"],
    rows: [{ name: "Ada", age: 36 }],
    stats: { nodes_created: 0 },
    notifications: [],
    error: null,
    ...overrides,
  }) as never;

describe("v2Success", () => {
  it("projects row objects by column order", () => {
    expect(v2Success(envelope())).toEqual({ data: { fields: ["name", "age"], values: [["Ada", 36]] } });
  });

  it("turns a missing property into null, not undefined", () => {
    const body = v2Success(envelope({ rows: [{ name: "Ada" }] })) as { data: { values: unknown[][] } };
    expect(body.data.values).toEqual([["Ada", null]]);
  });

  it("omits empty notifications and zeroed stats", () => {
    const body = v2Success(envelope()) as Record<string, unknown>;
    expect(body.notifications).toBeUndefined();
    expect(body.stats).toBeUndefined();
  });
});

describe("v2Failure", () => {
  it("passes the engine's own code through", () => {
    const body = v2Failure(
      envelope({ error: "bad", errorCode: "Neo.ClientError.Statement.SyntaxError" }),
      "Neo.DatabaseError.General.UnknownError",
    );
    expect(body.errors[0]!.code).toBe("Neo.ClientError.Statement.SyntaxError");
    expect(body.errors[0]!.message).toBe("bad");
  });

  it("falls back only when the engine classified nothing", () => {
    expect(v2Failure(envelope({ error: "bad" }), "Neo.DatabaseError.General.UnknownError").errors[0]!.code)
      .toBe("Neo.DatabaseError.General.UnknownError");
  });
});

describe("parseStatement", () => {
  it("requires a statement where the route does", () => {
    expect(parseStatement(null, { requireStatement: true })).toEqual({
      error: { code: "Neo.ClientError.Request.Invalid", message: "statement is required" },
    });
    expect(parseStatement(null, { requireStatement: false })).toEqual({});
  });

  it("accepts parameters and a budget", () => {
    expect(
      parseStatement({ statement: "RETURN $n", parameters: { n: 1 }, maxExecutionTime: 250 }, { requireStatement: true }),
    ).toEqual({ statement: "RETURN $n", parameters: { n: 1 }, maxExecutionTime: 250 });
  });

  it("refuses a non-object body, an empty statement and a non-list of parameters", () => {
    for (const body of [[], { statement: "" }, { statement: "RETURN 1", parameters: 7 }]) {
      expect("error" in parseStatement(body, { requireStatement: true })).toBe(true);
    }
  });

  it("keeps positional parameters, which is what SQL binds", () => {
    // Cypher's parameters are named, SQL's are positional. The host carries
    // either and lets the engine bind; refusing arrays here would make the SQL
    // dialect unreachable through the wire.
    expect(
      parseStatement({ statement: "SELECT ?", parameters: [1, "a"] }, { requireStatement: true }),
    ).toEqual({ statement: "SELECT ?", parameters: [1, "a"] });
  });

  it("normalises accessMode and refuses anything else", () => {
    const read = parseStatement({ statement: "RETURN 1", accessMode: "read" }, { requireStatement: true });
    expect("error" in read).toBe(false);
    expect((read as { accessMode: string }).accessMode).toBe("READ");
    expect("error" in parseStatement({ statement: "RETURN 1", accessMode: "rw" }, { requireStatement: true })).toBe(true);
  });
});

describe("tokenFromAuthorization", () => {
  it("reads bearer and basic, ignoring the basic username", () => {
    expect(tokenFromAuthorization("Bearer abc")).toBe("abc");
    expect(tokenFromAuthorization(`Basic ${btoa("neo4j:secret")}`)).toBe("secret");
    expect(tokenFromAuthorization(`Basic ${btoa("secret")}`)).toBe("secret");
  });

  it("returns null for nothing, or an unknown scheme", () => {
    expect(tokenFromAuthorization(null)).toBeNull();
    expect(tokenFromAuthorization("Digest abc")).toBeNull();
  });
});

describe("content types and the transaction block", () => {
  it("accepts JSON and the vnd.neo4j.query family", () => {
    expect(acceptsContentType("application/json; charset=utf-8")).toBe(true);
    expect(acceptsContentType("application/vnd.neo4j.query.v2+json")).toBe(true);
    expect(acceptsContentType("text/plain")).toBe(false);
    expect(acceptsContentType(null)).toBe(false);
  });

  it("renders expires only when the registry has one", () => {
    expect(transactionBlock("tx-1", null)).toEqual({ id: "tx-1" });
    expect(transactionBlock("tx-1", 0)).toEqual({ id: "tx-1", expires: "1970-01-01T00:00:00.000Z" });
  });

  it("advertises durelate's own surface beside Neo4j's", () => {
    const document = discovery("https://example.test");
    expect(document.query).toBe("https://example.test/db/{databaseName}/query/v2");
    expect(document.durelate.openapi).toBe("https://example.test/openapi.json");
  });
});
