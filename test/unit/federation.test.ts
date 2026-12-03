import { describe, expect, it } from "bun:test";
import {
  columnsLiteral,
  diffRelation,
  noChanges,
  sqlChanges,
  SQLITE_DIALECT,
  POSTGRES_DIALECT,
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

describe("diffRelation", () => {
  const columns = [
    { name: "email", type: "string" as const },
    { name: "spend", type: "number" as const },
    { name: "tier", type: "string" as const },
  ];
  const before = {
    name: "scores",
    columns,
    key: ["email"],
    rows: [
      ["ada@example.com", 770.49, "vip"],
      ["grace@example.com", 573.25, "vip"],
      ["gone@example.com", 1.0, "casual"],
    ],
    truncated: false,
  };

  it("reports what was added, removed and changed, and nothing else", () => {
    const changes = diffRelation(before, {
      ...before,
      rows: [
        ["ada@example.com", 770.49, "regular"],
        ["grace@example.com", 573.25, "vip"],
        ["new@example.com", 5.0, "casual"],
      ],
    });
    expect(changes).toEqual({
      added: [["new@example.com", 5.0, "casual"]],
      removed: [["gone@example.com", 1.0, "casual"]],
      changed: [["ada@example.com", 770.49, "regular"]],
    });
    expect(noChanges(changes!)).toBe(false);
  });

  it("says nothing changed when nothing did", () => {
    const changes = diffRelation(before, { ...before, rows: before.rows.map((row) => [...row]) });
    expect(noChanges(changes!)).toBe(true);
  });

  it("refuses to diff a relation with no key, rather than guess", () => {
    expect(diffRelation({ ...before, key: [] }, { ...before, key: [] })).toBeNull();
    expect(diffRelation({ ...before, key: ["missing"] }, before)).toBeNull();
  });

  it("keeps two rows that have no key yet apart", () => {
    // A graph node's id is assigned by the peer, so a newly created row has
    // none. Two of them are two rows, not one.
    const generated = {
      name: "Person",
      columns: [
        { name: "id", type: "integer" as const },
        { name: "email", type: "string" as const },
        { name: "spend", type: "number" as const },
      ],
      key: ["id"],
      generated: true,
      rows: [] as unknown[][],
      truncated: false,
    };
    const changes = diffRelation(generated, {
      ...generated,
      rows: [
        [null, "a@example.com", 1.0],
        [null, "b@example.com", 2.0],
      ],
    });
    expect(changes!.added).toHaveLength(2);
  });

  it("treats a null key as a real value when the key is not generated", () => {
    const fixed = { ...before, rows: [["a@example.com", 1.0, null]] };
    const changes = diffRelation(fixed, { ...fixed, rows: [["a@example.com", 1.0, "vip"]] });
    expect(changes!.changed).toEqual([["a@example.com", 1.0, "vip"]]);
  });
});

describe("sqlChanges", () => {
  const relation = {
    name: "scores",
    columns: [
      { name: "email", type: "string" as const },
      { name: "spend", type: "number" as const },
      { name: "tier", type: "string" as const },
    ],
    key: ["email"],
  };

  it("builds an insert, an update and a delete, with the key in the WHERE", () => {
    const plan = sqlChanges(SQLITE_DIALECT, relation, {
      added: [["new@example.com", 1.5, "casual"]],
      removed: [["gone@example.com", 2.0, "vip"]],
      changed: [["ada@example.com", 770.49, "regular"]],
    });
    expect(plan).toEqual([
      { statement: 'DELETE FROM "scores" WHERE "email" = ?', params: ["gone@example.com"] },
      {
        statement: 'INSERT INTO "scores" ("email", "spend", "tier") VALUES (?, ?, ?)',
        params: ["new@example.com", 1.5, "casual"],
      },
      {
        statement: 'UPDATE "scores" SET "spend" = ?, "tier" = ? WHERE "email" = ?',
        params: [770.49, "regular", "ada@example.com"],
      },
    ]);
  });

  it("numbers placeholders for postgres", () => {
    const plan = sqlChanges(POSTGRES_DIALECT, relation, {
      added: [],
      removed: [],
      changed: [["ada@example.com", 770.49, "regular"]],
    });
    expect(plan[0]!.statement).toBe('UPDATE "scores" SET "spend" = $1, "tier" = $2 WHERE "email" = $3');
  });

  it("updates only the columns that are not the key", () => {
    const plan = sqlChanges(SQLITE_DIALECT, { ...relation, key: ["email", "spend"] }, {
      added: [],
      removed: [],
      changed: [["ada@example.com", 770.49, "vip"]],
    });
    expect(plan[0]!.statement).toBe('UPDATE "scores" SET "tier" = ? WHERE "email" = ? AND "spend" = ?');
    expect(plan[0]!.params).toEqual(["vip", "ada@example.com", 770.49]);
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
