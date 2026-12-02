/**
 * The schema document, assembled from canned engine envelopes.
 *
 * `readSchema` takes a runner, so the document's composition — declared types,
 * catalog-derived types, constraints, indexes, the ontology, counts and the
 * version — is testable without a database.
 */

import { describe, expect, it } from "bun:test";
import { readSchema } from "../../src/schema.ts";
import type { WireEnvelope } from "../../src/wire.ts";

const envelope = (rows: Array<Record<string, unknown>>): WireEnvelope => ({
  columns: Object.keys(rows[0] ?? {}),
  rows,
  stats: {},
  error: null,
});

const SPEC = `{
  (:\`Person\` => :\`Resident\` {\`name\` :: STRING NOT NULL}),
  (:\`Person\` =>)-[:\`FOLLOWS\` => {\`since\` :: INTEGER}]->(:\`Person\` =>)
}`;

function runner(options: { ontology?: string | null; ontologyError?: boolean } = {}) {
  return (cypher: string): WireEnvelope => {
    if (cypher.startsWith("SHOW CURRENT GRAPH TYPE")) return envelope([{ specification: SPEC }]);
    if (cypher.startsWith("SHOW CONSTRAINTS")) {
      return envelope([
        {
          id: 0,
          name: "person_name",
          type: "NODE_PROPERTY_UNIQUENESS",
          entityType: "NODE",
          labelsOrTypes: ["Person"],
          properties: ["name"],
          propertyType: null,
          enforcedLabel: null,
          ownedIndex: "person_name",
          createStatement: "CREATE CONSTRAINT …",
        },
      ]);
    }
    if (cypher.startsWith("SHOW INDEXES")) {
      return envelope([
        {
          name: "index_1",
          state: "ONLINE",
          type: "LOOKUP",
          entityType: "NODE",
          labelsOrTypes: null,
          properties: null,
          indexProvider: "token-lookup-1.0",
          owningConstraint: null,
          readCount: Math.random(),
        },
      ]);
    }
    if (cypher.startsWith("CALL db.labels")) {
      return envelope([{ label: "Person" }, { label: "Resident" }, { label: "Loose" }]);
    }
    if (cypher.startsWith("CALL db.relationshipTypes")) {
      return envelope([{ relationshipType: "FOLLOWS" }, { relationshipType: "LOOSE_REL" }]);
    }
    if (cypher.startsWith("CALL db.propertyKeys")) {
      return envelope([{ propertyKey: "name" }, { propertyKey: "since" }, { propertyKey: "x" }]);
    }
    if (cypher.startsWith("CALL db.ontology.get")) {
      return options.ontologyError
        ? { columns: [], rows: [], stats: {}, error: "preview feature 'ontology' is not enabled" }
        : envelope([{ ontology: options.ontology ?? null }]);
    }
    if (cypher.startsWith("MATCH (n:")) {
      return envelope([{ c: cypher.includes("Person") ? 3 : 1 }]);
    }
    if (cypher.startsWith("MATCH ()-[r:")) return envelope([{ c: 2 }]);
    return envelope([]);
  };
}

describe("readSchema", () => {
  it("publishes declared element types and catalog-derived ones", async () => {
    const document = await readSchema(runner(), { graph: "g_test" });

    const person = document.element_types.nodes.find((node) => node.id === "nt:Person");
    expect(person).toEqual({
      id: "nt:Person",
      kind: "node",
      identifying_label: "Person",
      labels: ["Person", "Resident"],
      properties: [{ key: "name", type: "STRING", required: true }],
      declared: true,
    });

    // A label the graph type does not name is still addressable — with nothing
    // guessed about its shape.
    const loose = document.element_types.nodes.find((node) => node.id === "nt:Loose");
    expect(loose).toEqual({
      id: "nt:Loose",
      kind: "node",
      identifying_label: "Loose",
      labels: ["Loose"],
      properties: [],
      declared: false,
    });

    const follows = document.element_types.relationships.find((rel) => rel.id === "rt:FOLLOWS");
    expect(follows?.source).toEqual(["nt:Person"]);
    expect(follows?.declared).toBe(true);

    const looseRel = document.element_types.relationships.find((rel) => rel.id === "rt:LOOSE_REL");
    expect(looseRel).toEqual({
      id: "rt:LOOSE_REL",
      kind: "relationship",
      type: "LOOSE_REL",
      source: [],
      target: [],
      properties: [],
      declared: false,
    });
  });

  it("does not duplicate a label the graph type implies", async () => {
    const document = await readSchema(runner(), { graph: "g_test" });
    expect(document.element_types.nodes.filter((node) => node.id === "nt:Resident")).toEqual([]);
  });

  it("keeps the version stable across volatile fields", async () => {
    const first = await readSchema(runner(), { graph: "g_test" });
    const second = await readSchema(runner(), { graph: "g_test" });
    // `readCount` is random in the fake runner and `generated_at` moves.
    expect(second.version).toBe(first.version);
    expect(first.indexes[0]!.name).toBe("index_1");
  });

  it("changes the version when the schema changes", async () => {
    const base = await readSchema(runner(), { graph: "g_test" });
    const withOntology = await readSchema(runner({ ontology: "{ spec: 'x' }" }), { graph: "g_test" });
    expect(withOntology.version).not.toBe(base.version);
  });

  it("carries the ontology verbatim, and null when the engine refuses it", async () => {
    expect((await readSchema(runner({ ontology: "document-bytes" }), { graph: "g_test" })).ontology)
      .toBe("document-bytes");
    expect((await readSchema(runner({ ontologyError: true }), { graph: "g_test" })).ontology).toBeNull();
  });

  it("counts only when asked, and never in the version", async () => {
    const plain = await readSchema(runner(), { graph: "g_test" });
    expect(plain.counts).toBeUndefined();

    const counted = await readSchema(runner(), { graph: "g_test", counts: true });
    expect(counted.counts).toEqual({ "nt:Person": 3, "nt:Resident": 1, "nt:Loose": 1, "rt:FOLLOWS": 2, "rt:LOOSE_REL": 2 });
    expect(counted.version).toBe(plain.version);
  });
});
