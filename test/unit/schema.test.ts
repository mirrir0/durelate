/**
 * The graph-type parser: the one piece of the schema system that reads text
 * the engine printed. Every case here is a shape `SHOW CURRENT GRAPH TYPE`
 * actually produced against the vendored bundle.
 */

import { describe, expect, it } from "bun:test";
import { parseGraphType, quote } from "../../src/schema.ts";

describe("parseGraphType", () => {
  it("reads an empty graph type", () => {
    expect(parseGraphType("{}")).toEqual({ nodes: [], relationships: [], parsed: true });
    expect(parseGraphType("  ")).toEqual({ nodes: [], relationships: [], parsed: true });
  });

  it("reads a constraint-only body as no element types", () => {
    const spec = `{
  CONSTRAINT \`person_name\` FOR (\`n\`:\`Person\`) REQUIRE (\`n\`.\`name\`) IS UNIQUE
}`;
    const parsed = parseGraphType(spec);
    expect(parsed.parsed).toBe(true);
    expect(parsed.nodes).toEqual([]);
    expect(parsed.relationships).toEqual([]);
  });

  it("reads a node element type with implied labels and typed properties", () => {
    const parsed = parseGraphType(`{
  (:\`Person\` => :\`Resident\` {\`name\` :: STRING NOT NULL, \`age\` :: INTEGER})
}`);
    expect(parsed.parsed).toBe(true);
    expect(parsed.nodes).toEqual([
      {
        id: "nt:Person",
        kind: "node",
        identifying_label: "Person",
        labels: ["Person", "Resident"],
        properties: [
          { key: "name", type: "STRING", required: true },
          { key: "age", type: "INTEGER", required: false },
        ],
        declared: true,
      },
    ]);
  });

  it("reads a node element type with several implied labels", () => {
    const parsed = parseGraphType("{\n  (:`Pet` => :`Animal`&`Resident` {`name` :: ANY})\n}");
    expect(parsed.nodes[0]!.labels).toEqual(["Pet", "Animal", "Resident"]);
    expect(parsed.nodes[0]!.properties[0]!.type).toBe("ANY");
  });

  it("reads a relationship element type with its endpoints", () => {
    const parsed = parseGraphType(`{
  (:\`Person\` =>)-[:\`FOLLOWS\` => {\`since\` :: INTEGER}]->(:\`Person\` =>)
}`);
    expect(parsed.relationships).toEqual([
      {
        id: "rt:FOLLOWS",
        kind: "relationship",
        type: "FOLLOWS",
        source: ["nt:Person"],
        target: ["nt:Person"],
        properties: [{ key: "since", type: "INTEGER", required: false }],
        declared: true,
      },
    ]);
  });

  it("reads both kinds in one body", () => {
    const parsed = parseGraphType(`{
  (:\`A\` => :\`B\`&\`C\` {\`x\` :: INTEGER}),
  (:\`D\` => {\`y\` :: STRING}),
  (:\`A\` =>)-[:\`R1\` =>]->(:\`D\` =>),
  (:\`A\` =>)-[:\`R2\` => {\`w\` :: FLOAT}]->(:\`D\` =>)
}`);
    expect(parsed.parsed).toBe(true);
    expect(parsed.nodes.map((node) => node.identifying_label)).toEqual(["A", "D"]);
    expect(parsed.relationships.map((rel) => rel.type)).toEqual(["R1", "R2"]);
  });

  it("does not split on a comma inside a quoted label or a generic type", () => {
    const parsed = parseGraphType(`{
  (:\`Odd, Name\` => {\`tags\` :: LIST<STRING NOT NULL>}),
  (:\`Other\` => {\`v\` :: ANY})
}`);
    expect(parsed.parsed).toBe(true);
    expect(parsed.nodes[0]!.identifying_label).toBe("Odd, Name");
    expect(parsed.nodes[0]!.properties[0]!.type).toBe("LIST<STRING NOT NULL>");
    expect(parsed.nodes[1]!.identifying_label).toBe("Other");
  });

  it("never throws on a form it does not read", () => {
    for (const spec of ["{ (:`A` => {`x` :: STRING}", "{ (:`A` => }", "not a graph type", "{"]) {
      const parsed = parseGraphType(spec);
      expect(parsed.parsed).toBe(false);
      expect(parsed.nodes).toEqual([]);
      expect(parsed.relationships).toEqual([]);
    }
  });
});

describe("quote", () => {
  it("doubles backticks so an identifier cannot escape its quoting", () => {
    expect(quote("plain")).toBe("`plain`");
    expect(quote("a`b")).toBe("`a``b`");
  });
});
