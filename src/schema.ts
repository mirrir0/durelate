/**
 * The schema system: what a graph is, as a versioned document.
 *
 * Cypher's own model is *element types*, not a flat label list. A node element
 * type is an identifying label, its implied labels and its typed properties:
 *
 *     (:`Person` => :`Resident` {`name` :: STRING NOT NULL})
 *
 * A relationship element type is an identifying type, its source and target
 * node element types, and its typed properties:
 *
 *     (:`Person` =>)-[:`FOLLOWS` => {`since` :: INTEGER}]->(:`Person` =>)
 *
 * That is exactly what `SHOW CURRENT GRAPH TYPE` prints (CIP-184), and it is
 * the only unit an authorization model can safely be written against: a grant
 * on `:Resident` alone is ambiguous, because `Person`, `Pet` and `Robot` may
 * all imply it. A grant on an *element type* carries its implied labels and its
 * endpoints with it, so it cannot silently widen.
 *
 * Everything else in the document is Cypher's own catalog, read back verbatim:
 * `SHOW CONSTRAINTS`, `SHOW INDEXES`, `db.labels()`, `db.relationshipTypes()`,
 * `db.propertyKeys()`, and the stored ontology document when one was set.
 *
 * Two rules keep the document honest:
 *
 * - **Types are declared or absent.** A property is `ANY` unless the graph
 *   type or a `*_PROPERTY_TYPE` constraint says otherwise. Cypher's catalog
 *   carries no types, and inferring them by sampling is a scan that can change
 *   without any DDL.
 * - **Counts are opt-in.** Counting is a scan, so `?counts=true` asks for it
 *   explicitly, and the counts never enter the version hash — the version
 *   identifies the schema, not the data.
 */

import { ENGINE_VERSION } from "./wire.ts";
import type { WireEnvelope } from "./wire.ts";

export interface NodeProperty {
  key: string;
  type: string;
  required: boolean;
}

export interface NodeElementType {
  id: string;
  kind: "node";
  /** The label that identifies the type. */
  identifying_label: string;
  /** The identifying label plus every implied label. */
  labels: string[];
  properties: NodeProperty[];
  /**
   * True when the graph type declares this type; false when it exists only in
   * the catalog (a label the data carries with no declared shape). An
   * undeclared type has no implied labels and no property types — the catalog
   * cannot supply either without sampling, which this document refuses to do.
   */
  declared: boolean;
}

export interface RelationshipElementType {
  id: string;
  kind: "relationship";
  type: string;
  /** Element type ids of the source node types; empty means "any". */
  source: string[];
  target: string[];
  properties: NodeProperty[];
  /** See {@link NodeElementType.declared}. */
  declared: boolean;
}

export interface ConstraintRow {
  id: number | null;
  name: string;
  type: string;
  entityType: string;
  labelsOrTypes: string[] | null;
  properties: string[] | null;
  propertyType: string | null;
  enforcedLabel: string | null;
  ownedIndex: string | null;
  createStatement: string | null;
}

export interface IndexRow {
  name: string;
  state: string;
  type: string;
  entityType: string;
  labelsOrTypes: string[] | null;
  properties: string[] | null;
  indexProvider: string;
  owningConstraint: string | null;
}

export interface SchemaDocument {
  /** sha256 over the schema-bearing parts of this document. */
  version: string;
  graph: string;
  generated_at: number;
  engine: { name: "relate"; version: string };
  graph_type: { specification: string; parsed: boolean };
  element_types: {
    nodes: NodeElementType[];
    relationships: RelationshipElementType[];
  };
  labels: string[];
  relationship_types: string[];
  property_keys: string[];
  constraints: ConstraintRow[];
  indexes: IndexRow[];
  ontology: string | null;
  counts?: Record<string, number>;
}

export const nodeTypeId = (label: string): string => `nt:${label}`;
export const relationshipTypeId = (type: string): string => `rt:${type}`;

/** Quote an identifier for Cypher: backticks doubled, then wrapped. */
export const quote = (name: string): string => `\`${name.replaceAll("`", "``")}\``;

// --- the graph-type specification parser ------------------------------------

/**
 * Split on a separator at bracket depth zero, ignoring separators inside
 * backtick-quoted names. The specification is engine-printed, so the quoting is
 * regular — but a label may itself contain a comma or a brace, which is why
 * this is a scanner and not a `split`.
 */
function splitTopLevel(body: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === "`") {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    // `=>` and `->` are arrows, not brackets: a `>` here would close a depth
    // it never opened, and the next top-level comma would stop splitting.
    if (char === ">" && (body[i - 1] === "=" || body[i - 1] === "-")) continue;
    if ("({[<".includes(char)) depth += 1;
    else if (")}]>".includes(char)) depth -= 1;
    else if (char === separator && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** A cursor over one element-type entry. */
class Cursor {
  #text: string;
  #at = 0;

  constructor(text: string) {
    this.#text = text;
  }

  get done(): boolean {
    return this.#at >= this.#text.length;
  }

  peek(): string {
    return this.#text[this.#at] ?? "";
  }

  eat(literal: string): boolean {
    if (!this.#text.startsWith(literal, this.#at)) return false;
    this.#at += literal.length;
    return true;
  }

  expect(literal: string): void {
    if (!this.eat(literal)) {
      throw new Error(`durelate: expected ${JSON.stringify(literal)} at ${this.#at} in ${this.#text}`);
    }
  }

  skipSpace(): void {
    while (!this.done && /\s/.test(this.peek())) this.#at += 1;
  }

  /** A backtick-quoted name, unescaped. */
  quotedName(): string {
    this.skipSpace();
    this.expect("`");
    let out = "";
    while (!this.done) {
      const char = this.peek();
      this.#at += 1;
      if (char === "`") {
        if (this.peek() === "`") {
          out += "`";
          this.#at += 1;
          continue;
        }
        return out;
      }
      out += char;
    }
    throw new Error("durelate: unterminated quoted name in a graph type");
  }

  /** `{` … `}` — the raw body, braces excluded. */
  braced(): string {
    this.skipSpace();
    this.expect("{");
    const start = this.#at;
    let depth = 1;
    let quoted = false;
    while (!this.done) {
      const char = this.peek();
      this.#at += 1;
      if (char === "`") quoted = !quoted;
      else if (!quoted && char === "{") depth += 1;
      else if (!quoted && char === "}") {
        depth -= 1;
        if (depth === 0) return this.#text.slice(start, this.#at - 1);
      }
    }
    throw new Error("durelate: unterminated property map in a graph type");
  }
}

/** One `{`k` :: TYPE [NOT NULL]}` body → typed properties. */
function parseProperties(body: string): NodeProperty[] {
  return splitTopLevel(body, ",").map((entry) => {
    const match = /^`((?:[^`]|``)*)`\s*::\s*([\s\S]+)$/.exec(entry);
    if (!match) throw new Error(`durelate: cannot read property ${JSON.stringify(entry)}`);
    let type = match[2]!.trim();
    let required = false;
    if (/\sNOT\s+NULL$/i.test(type)) {
      required = true;
      type = type.replace(/\sNOT\s+NULL$/i, "").trim();
    }
    return { key: match[1]!.replaceAll("``", "`"), type, required };
  });
}

/** A node reference inside a relationship element type: `(:`A` =>)` or `()`. */
function parseNodeRef(cursor: Cursor): string[] {
  cursor.skipSpace();
  cursor.expect("(");
  cursor.skipSpace();
  const labels: string[] = [];
  if (cursor.eat(":")) {
    labels.push(cursor.quotedName());
    while (cursor.eat(":")) labels.push(cursor.quotedName());
  }
  cursor.skipSpace();
  if (cursor.eat("=>")) {
    cursor.skipSpace();
    if (cursor.eat(":")) {
      labels.push(cursor.quotedName());
      while (cursor.eat("&")) {
        cursor.skipSpace();
        cursor.eat(":");
        labels.push(cursor.quotedName());
      }
    }
    cursor.skipSpace();
    if (cursor.peek() === "{") cursor.braced();
  }
  cursor.skipSpace();
  cursor.expect(")");
  return labels;
}

function parseNodeEntry(entry: string): NodeElementType {
  const cursor = new Cursor(entry);
  cursor.expect("(");
  cursor.skipSpace();
  cursor.expect(":");
  const identifying = cursor.quotedName();
  cursor.skipSpace();
  cursor.expect("=>");
  cursor.skipSpace();
  const implied: string[] = [];
  if (cursor.eat(":")) {
    implied.push(cursor.quotedName());
    while (cursor.eat("&")) {
      cursor.skipSpace();
      // The engine prints `:B`&`C`: the colon introduces the list, and the
      // `&`-joined names after it carry none. Accept one anyway, so a future
      // printer that repeats it does not break the document.
      cursor.eat(":");
      implied.push(cursor.quotedName());
    }
  }
  cursor.skipSpace();
  const properties = cursor.peek() === "{" ? parseProperties(cursor.braced()) : [];
  cursor.skipSpace();
  cursor.expect(")");
  if (!cursor.done) throw new Error(`durelate: trailing text in ${JSON.stringify(entry)}`);
  return {
    id: nodeTypeId(identifying),
    kind: "node",
    identifying_label: identifying,
    labels: [identifying, ...implied],
    properties,
    declared: true,
  };
}

function parseRelationshipEntry(entry: string): RelationshipElementType {
  const cursor = new Cursor(entry);
  const source = parseNodeRef(cursor);
  cursor.skipSpace();
  cursor.expect("-[:");
  cursor.skipSpace();
  const type = cursor.quotedName();
  cursor.skipSpace();
  cursor.expect("=>");
  cursor.skipSpace();
  const properties = cursor.peek() === "{" ? parseProperties(cursor.braced()) : [];
  cursor.skipSpace();
  cursor.expect("]");
  cursor.skipSpace();
  cursor.expect("->");
  const target = parseNodeRef(cursor);
  if (!cursor.done) throw new Error(`durelate: trailing text in ${JSON.stringify(entry)}`);
  return {
    id: relationshipTypeId(type),
    kind: "relationship",
    type,
    source: source.map(nodeTypeId),
    target: target.map(nodeTypeId),
    properties,
    declared: true,
  };
}

export interface ParsedGraphType {
  nodes: NodeElementType[];
  relationships: RelationshipElementType[];
  parsed: boolean;
}

/**
 * Read `SHOW CURRENT GRAPH TYPE`'s specification into element types.
 *
 * Tolerant by design: the specification is engine-printed and may carry a form
 * this parser has not seen (an optional property, a future constraint kind). A
 * parse failure never fails the schema route — the specification itself is
 * returned verbatim beside `parsed: false`, so a consumer can still read it and
 * a test can catch the drift.
 */
export function parseGraphType(specification: string): ParsedGraphType {
  const empty: ParsedGraphType = { nodes: [], relationships: [], parsed: true };
  const trimmed = specification.trim();
  if (trimmed === "" || trimmed === "{}") return empty;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return { ...empty, parsed: false };
  }
  const nodes: NodeElementType[] = [];
  const relationships: RelationshipElementType[] = [];
  try {
    for (const entry of splitTopLevel(trimmed.slice(1, -1), ",")) {
      if (/^CONSTRAINT\b/i.test(entry)) continue;
      if (entry.includes("-[")) relationships.push(parseRelationshipEntry(entry));
      else nodes.push(parseNodeEntry(entry));
    }
  } catch {
    return { nodes: [], relationships: [], parsed: false };
  }
  return { nodes, relationships, parsed: true };
}

/**
 * Add the catalog's labels and relationship types the graph type does not
 * declare, as `declared: false` element types.
 *
 * A graph with no graph type still has labels; refusing to publish them would
 * leave a consumer with nothing to address on day one. What the catalog cannot
 * say — implied labels, property types, endpoints — stays empty rather than
 * guessed.
 */
export function withObserved(
  parsed: ParsedGraphType,
  labels: string[],
  relationshipTypes: string[],
): { nodes: NodeElementType[]; relationships: RelationshipElementType[] } {
  const declaredLabels = new Set(parsed.nodes.flatMap((node) => node.labels));
  const nodes = [...parsed.nodes];
  for (const label of labels) {
    if (declaredLabels.has(label)) continue;
    nodes.push({
      id: nodeTypeId(label),
      kind: "node",
      identifying_label: label,
      labels: [label],
      properties: [],
      declared: false,
    });
  }

  const declaredTypes = new Set(parsed.relationships.map((rel) => rel.type));
  const relationships = [...parsed.relationships];
  for (const type of relationshipTypes) {
    if (declaredTypes.has(type)) continue;
    relationships.push({
      id: relationshipTypeId(type),
      kind: "relationship",
      type,
      source: [],
      target: [],
      properties: [],
      declared: false,
    });
  }
  return { nodes, relationships };
}

// --- reading the schema off a live graph ------------------------------------

/** Runs one statement and returns its envelope. */
export type Runner = (cypher: string) => WireEnvelope;

const rows = (envelope: WireEnvelope): Array<Record<string, unknown>> =>
  Array.isArray(envelope.rows) ? envelope.rows : [];

const column = (envelope: WireEnvelope, name: string): string[] =>
  rows(envelope)
    .map((row) => row[name])
    .filter((value): value is string => typeof value === "string");

function strings(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * The schema-bearing parts of the document, in a fixed key order — the input
 * to the version hash. Counts and `generated_at` are deliberately absent: the
 * version names the schema, so two reads of an unchanged graph agree even as
 * rows are written.
 */
function versioned(document: Omit<SchemaDocument, "version" | "generated_at" | "counts">): string {
  return JSON.stringify({
    graph: document.graph,
    engine: document.engine,
    graph_type: document.graph_type,
    element_types: document.element_types,
    labels: document.labels,
    relationship_types: document.relationship_types,
    property_keys: document.property_keys,
    // Constraint ids and index read counters are volatile — a schema read
    // bumps `readCount` itself — so the version projects only the fields that
    // describe the schema. The document still carries the rest for a human.
    constraints: document.constraints.map((constraint) => ({
      name: constraint.name,
      type: constraint.type,
      entityType: constraint.entityType,
      labelsOrTypes: constraint.labelsOrTypes,
      properties: constraint.properties,
      propertyType: constraint.propertyType,
      enforcedLabel: constraint.enforcedLabel,
      ownedIndex: constraint.ownedIndex,
      createStatement: constraint.createStatement,
    })),
    indexes: document.indexes.map((index) => ({
      name: index.name,
      state: index.state,
      type: index.type,
      entityType: index.entityType,
      labelsOrTypes: index.labelsOrTypes,
      properties: index.properties,
      indexProvider: index.indexProvider,
      owningConstraint: index.owningConstraint,
    })),
    ontology: document.ontology,
  });
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface ReadSchemaOptions {
  graph: string;
  counts?: boolean;
}

/**
 * Read a graph's schema. Every statement is a read; nothing here mutates.
 *
 * `db.ontology.get()` needs the `ontology` preview feature, which durelate
 * enables at open. If the engine refuses it anyway, the document carries
 * `ontology: null` rather than failing: the graph type is the primary source.
 */
export async function readSchema(run: Runner, options: ReadSchemaOptions): Promise<SchemaDocument> {
  const specification = stringOrNull(
    rows(run(`SHOW CURRENT GRAPH TYPE YIELD specification`))[0]?.specification,
  );
  const parsed = parseGraphType(specification ?? "{}");

  const constraints: ConstraintRow[] = rows(run(`SHOW CONSTRAINTS`)).map((row) => ({
    id: numberOrNull(row.id),
    name: String(row.name ?? ""),
    type: String(row.type ?? ""),
    entityType: String(row.entityType ?? ""),
    labelsOrTypes: strings(row.labelsOrTypes),
    properties: strings(row.properties),
    propertyType: stringOrNull(row.propertyType),
    enforcedLabel: stringOrNull(row.enforcedLabel),
    ownedIndex: stringOrNull(row.ownedIndex),
    createStatement: stringOrNull(row.createStatement),
  }));

  const indexes: IndexRow[] = rows(run(`SHOW INDEXES`)).map((row) => ({
    name: String(row.name ?? ""),
    state: String(row.state ?? ""),
    type: String(row.type ?? ""),
    entityType: String(row.entityType ?? ""),
    labelsOrTypes: strings(row.labelsOrTypes),
    properties: strings(row.properties),
    indexProvider: String(row.indexProvider ?? ""),
    owningConstraint: stringOrNull(row.owningConstraint),
  }));

  const labels = column(run(`CALL db.labels() YIELD label RETURN label`), "label");
  const relationshipTypes = column(
    run(`CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType`),
    "relationshipType",
  );
  const propertyKeys = column(
    run(`CALL db.propertyKeys() YIELD propertyKey RETURN propertyKey`),
    "propertyKey",
  );

  const ontologyEnvelope = run(`CALL db.ontology.get() YIELD ontology RETURN ontology`);
  const ontology = ontologyEnvelope.error
    ? null
    : stringOrNull(rows(ontologyEnvelope)[0]?.ontology);

  const document = {
    graph: options.graph,
    engine: { name: "relate" as const, version: ENGINE_VERSION },
    graph_type: { specification: specification ?? "{}", parsed: parsed.parsed },
    element_types: withObserved(parsed, labels, relationshipTypes),
    labels,
    relationship_types: relationshipTypes,
    property_keys: propertyKeys,
    constraints,
    indexes,
    ontology,
  };

  const counts: Record<string, number> = {};
  if (options.counts) {
    for (const label of labels) {
      const envelope = run(`MATCH (n:${quote(label)}) RETURN count(n) AS c`);
      counts[nodeTypeId(label)] = Number(rows(envelope)[0]?.c ?? 0);
    }
    for (const type of relationshipTypes) {
      const envelope = run(`MATCH ()-[r:${quote(type)}]->() RETURN count(r) AS c`);
      counts[relationshipTypeId(type)] = Number(rows(envelope)[0]?.c ?? 0);
    }
  }

  return {
    version: await sha256Hex(versioned(document)),
    generated_at: Date.now(),
    ...document,
    ...(options.counts ? { counts } : {}),
  };
}
