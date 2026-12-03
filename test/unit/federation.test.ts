import { describe, expect, it } from "bun:test";
import {
  columnsLiteral,
  encodeCsv,
  isLinkName,
  referencedRelations,
  relationTypeOf,
  transferable,
} from "../../src/federation.ts";

const aliases = new Set(["warehouse", "social"]);

describe("referencedRelations", () => {
  it("finds a qualified name and ignores everything else", () => {
    expect(referencedRelations("SELECT * FROM warehouse.customers", aliases)).toEqual([
      { alias: "warehouse", relation: "customers" },
    ]);
  });

  it("finds several, once each, in first-seen order", () => {
    expect(
      referencedRelations(
        `SELECT c.email FROM warehouse.customers c
         JOIN warehouse.orders o ON o.customer_id = c.id
         JOIN social.Person p USING (email)
         JOIN warehouse.customers again ON again.email = c.email`,
        aliases,
      ),
    ).toEqual([
      { alias: "warehouse", relation: "customers" },
      { alias: "warehouse", relation: "orders" },
      { alias: "social", relation: "Person" },
    ]);
  });

  it("skips a string literal, where a dot is not a name", () => {
    expect(referencedRelations("SELECT 'warehouse.customers' AS note FROM warehouse.orders", aliases)).toEqual([
      { alias: "warehouse", relation: "orders" },
    ]);
  });

  it("skips a comment", () => {
    expect(
      referencedRelations("-- warehouse.customers\n/* social.Person */ SELECT * FROM social.Person", aliases),
    ).toEqual([{ alias: "social", relation: "Person" }]);
  });

  it("ignores a qualifier that is not a linked alias", () => {
    // `c.email` and `p.name` are row qualifiers, not relations, and the whole
    // point of checking the alias set is to not fetch them.
    expect(referencedRelations("SELECT c.email, p.name FROM social.Person p, warehouse.customers c", aliases)).toEqual([
      { alias: "social", relation: "Person" },
      { alias: "warehouse", relation: "customers" },
    ]);
  });

  it("matches a quoted alias, because quoting is how a caller escapes a name", () => {
    expect(referencedRelations('SELECT * FROM "warehouse"."customers"', aliases)).toEqual([
      { alias: "warehouse", relation: "customers" },
    ]);
  });

  it("tolerates whitespace around the dot", () => {
    expect(referencedRelations("SELECT * FROM social . Person", aliases)).toEqual([
      { alias: "social", relation: "Person" },
    ]);
  });

  it("is case-insensitive about the alias and keeps the relation's case", () => {
    expect(referencedRelations("SELECT * FROM WAREHOUSE.customers", aliases)).toEqual([
      { alias: "warehouse", relation: "customers" },
    ]);
  });

  it("does not match a bare name or a trailing dot", () => {
    expect(referencedRelations("SELECT warehouse FROM social", aliases)).toEqual([]);
    expect(referencedRelations("SELECT 1.5, a.", aliases)).toEqual([]);
  });

  it("finds nothing when there are no aliases", () => {
    expect(referencedRelations("SELECT * FROM warehouse.customers", new Set())).toEqual([]);
  });
});

describe("isLinkName", () => {
  it("accepts an identifier and refuses anything else", () => {
    expect(isLinkName("warehouse")).toBe(true);
    expect(isLinkName("_lake2")).toBe(true);
    expect(isLinkName("ware-house")).toBe(false);
    expect(isLinkName("2lake")).toBe(false);
    expect(isLinkName("lake; DROP")).toBe(false);
  });
});

describe("relationTypeOf", () => {
  it("maps the declared type an engine reports", () => {
    expect(relationTypeOf("INTEGER")).toBe("integer");
    expect(relationTypeOf("bigint")).toBe("integer");
    expect(relationTypeOf("REAL")).toBe("number");
    expect(relationTypeOf("numeric(10,2)")).toBe("number");
    expect(relationTypeOf("double precision")).toBe("number");
    expect(relationTypeOf("boolean")).toBe("boolean");
    expect(relationTypeOf("timestamp with time zone")).toBe("timestamp");
    expect(relationTypeOf("TEXT")).toBe("string");
  });

  it("falls back to string, which can carry anything", () => {
    expect(relationTypeOf(null)).toBe("string");
    expect(relationTypeOf("")).toBe("string");
    expect(relationTypeOf("uuid")).toBe("string");
  });
});

describe("encodeCsv", () => {
  const relation = {
    name: "customers",
    columns: [
      { name: "email", type: "string" as const },
      { name: "spend", type: "number" as const },
    ],
    rows: [["ada@example.com", 770.49]],
    truncated: false,
  };

  it("writes rows positionally, without a header", () => {
    expect(new TextDecoder().decode(encodeCsv(relation))).toBe("ada@example.com,770.49\n");
  });

  it("marks null distinctly from an empty string", () => {
    const text = new TextDecoder().decode(
      encodeCsv({ ...relation, rows: [[null, 0], ["", 0]] }),
    );
    expect(text).toBe("\\N,0\n\"\",0\n");
  });

  it("quotes what would otherwise break the row", () => {
    const text = new TextDecoder().decode(
      encodeCsv({
        ...relation,
        rows: [['a,b', 0], ['say "hi"', 0], ["two\nlines", 0], [" padded ", 0]],
      }),
    );
    expect(text).toBe('"a,b",0\n"say ""hi""",0\n"two\nlines",0\n" padded ",0\n');
  });

  it("writes booleans and refuses to invent a number", () => {
    const text = new TextDecoder().decode(
      encodeCsv({ ...relation, rows: [[true, Number.NaN], [false, Number.POSITIVE_INFINITY]] }),
    );
    expect(text).toBe("true,\\N\nfalse,\\N\n");
  });

  it("writes nothing for no rows, which is still a relation with columns", () => {
    expect(encodeCsv({ ...relation, rows: [] }).byteLength).toBe(0);
  });
});

describe("columnsLiteral", () => {
  it("names every column and its duckdb type, so nothing is inferred", () => {
    expect(
      columnsLiteral([
        { name: "email", type: "string" },
        { name: "spend", type: "number" },
        { name: "orders", type: "integer" },
        { name: "placed", type: "timestamp" },
      ]),
    ).toBe("{'email': 'VARCHAR', 'spend': 'DOUBLE', 'orders': 'BIGINT', 'placed': 'TIMESTAMP'}");
  });

  it("escapes a quote in a column name", () => {
    expect(columnsLiteral([{ name: "it's", type: "string" }])).toBe("{'it''s': 'VARCHAR'}");
  });
});

describe("transferable", () => {
  it("passes scalars through and stringifies what is not one", () => {
    expect(transferable("a")).toBe("a");
    expect(transferable(1)).toBe(1);
    expect(transferable(true)).toBe(true);
    expect(transferable(null)).toBe(null);
    expect(transferable(undefined)).toBe(null);
    expect(transferable(10n)).toBe(10);
    expect(transferable({ a: 1 })).toBe('{"a":1}');
  });
});
