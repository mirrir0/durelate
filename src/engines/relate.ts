/**
 * Relate, behind the engine contract.
 *
 * Everything Relate-specific lives here: the OPFS store, the WAL fold, the
 * wasm transaction handles, the `DRLI1` image, and the Cypher probes that
 * build the graph schema document. The host above it only sees
 * {@link GraphEngine}.
 *
 * Two Relate facts shape this file:
 *
 * - **The envelope is the engine's.** Relate classifies its own failures
 *   (`errorCode`, `errorGqlStatus`, `errorStage`, `errorRetryable`), so the
 *   mapping into {@link EngineResult} is a copy, not a translation.
 * - **The store is files.** `opfs://<id>` resolves through the shim to chunked
 *   SQLite rows, and a fold leaves dead slots behind, so `storageBytes()` is
 *   the sum of *live* slots — never `SUM(len)`, which counts reclaimed bytes.
 */

import { liveSlots, reclaim } from "../catalog.ts";
import { relationTypeOf, transferable } from "../federation.ts";
import { exportImage, importImage } from "../image.ts";
import { openGraph, parseEnvelope, type RelateDb } from "../relate.ts";
import { readSchema } from "../schema.ts";
import type { ShimStorage } from "../opfs-shim.ts";
import { ENGINE_VERSION, type WireEnvelope } from "../wire.ts";
import type {
  EngineDescriptor,
  EngineResult,
  GraphEngine,
  RelationChanges,
  RelationRows,
  QueryOptions,
  SourceDocumentBase,
} from "./types.ts";

const PREVIEW = "ontology";

/** A relation fetch is a read of one label; it does not need a full budget. */
const RELATION_TIMEOUT_MS = 10_000;

export const RELATE: EngineDescriptor = {
  kind: "relate",
  dialect: "cypher",
  version: `relate ${ENGINE_VERSION}`,
  snapshotFormat: "DRLI1",
  transactions: true,
  restore: "in-place",
  // Relate is one graph per store; there is no second store to mount.
  attach: false,
  federate: false,
  quack: false,
};

/** The engine's envelope, as the host's result. */
export function fromEnvelope(envelope: WireEnvelope): EngineResult {
  return {
    columns: envelope.columns ?? [],
    ...(envelope.columnTypes ? { columnTypes: envelope.columnTypes } : {}),
    rows: envelope.rows ?? [],
    stats: envelope.stats ?? {},
    ...(envelope.notifications ? { notifications: envelope.notifications } : {}),
    ...(envelope.elapsed_ms !== undefined ? { elapsed_ms: envelope.elapsed_ms } : {}),
    ...(envelope.plan !== undefined ? { plan: envelope.plan } : {}),
    ...((envelope as { bookmark?: string | null }).bookmark !== undefined
      ? { bookmark: (envelope as { bookmark?: string | null }).bookmark }
      : {}),
    error: envelope.error
      ? {
          code: envelope.errorCode ?? "Neo.DatabaseError.General.UnknownError",
          message: envelope.error,
          ...(envelope.errorGqlStatus ? { gqlStatus: envelope.errorGqlStatus } : {}),
          ...(envelope.errorStage ? { stage: envelope.errorStage } : {}),
          ...(envelope.errorRetryable !== undefined ? { retryable: envelope.errorRetryable } : {}),
        }
      : null,
  };
}

export class RelateEngine implements GraphEngine {
  readonly descriptor = RELATE;

  #db: RelateDb;
  #id: string;
  #storage: ShimStorage;
  #foldedAt = 0;

  private constructor(db: RelateDb, storage: ShimStorage, id: string) {
    this.#db = db;
    this.#storage = storage;
    this.#id = id;
    this.#foldedAt = this.#bytes();
  }

  static async open(storage: ShimStorage, id: string): Promise<RelateEngine> {
    return new RelateEngine(await openGraph(storage, id), storage, id);
  }

  /** The raw handle, for the tests and for the host's trap recovery. */
  get db(): RelateDb {
    return this.#db;
  }

  async query(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult> {
    this.#configure(options);
    try {
      return fromEnvelope(parseEnvelope(this.#db.execute(statement, params)));
    } finally {
      this.#reset();
    }
  }

  async script(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult[]> {
    this.#configure(options);
    try {
      const envelopes = this.#db.executeScript(statement, params) as unknown as string[];
      return envelopes.map((text) => fromEnvelope(parseEnvelope(text)));
    } finally {
      this.#reset();
    }
  }

  #configure(options: QueryOptions): void {
    this.#db.set_access_mode(options.readOnly === true);
    this.#db.set_statement_timeout(options.maxExecutionMs ?? null);
  }

  #reset(): void {
    this.#db.set_statement_timeout(null);
    this.#db.set_access_mode(false);
  }

  async txBegin(readOnly: boolean, maxExecutionMs: number): Promise<string> {
    const id = this.#db.tx_begin(readOnly);
    this.#db.txSetStatementTimeout(id, maxExecutionMs);
    return String(id);
  }

  async txQuery(txId: string, statement: string, params: string | null): Promise<EngineResult> {
    const id = Number(txId);
    return fromEnvelope(parseEnvelope(this.#db.tx_execute(id, statement, params)));
  }

  async txCommit(txId: string): Promise<EngineResult> {
    return fromEnvelope(parseEnvelope(this.#db.tx_commit(Number(txId))));
  }

  async txRollback(txId: string): Promise<void> {
    this.#db.tx_rollback(Number(txId));
  }

  async txCloseAll(): Promise<void> {
    this.#db.txCloseAll();
  }

  async checkpoint(): Promise<void> {
    this.#db.checkpoint();
    reclaim(this.#storage.sql, this.#id);
    this.#foldedAt = this.#bytes();
  }

  /**
   * Bytes the store actually uses — slots the catalog names.
   *
   * `SUM(relate_files.len)` would be a lie: a freed slot keeps its bytes until
   * reclaimed, so a store that just folded a WAL can report *more* allocated
   * bytes than before the fold.
   */
  async storageBytes(): Promise<number> {
    return this.#bytes();
  }

  #bytes(): number {
    const live = liveSlots(this.#storage.sql, this.#id);
    if (live.size === 0) return 0;
    const rows = this.#storage.sql
      .exec(`SELECT id, len FROM relate_files`)
      .toArray() as Array<{ id: number; len: number }>;
    let bytes = 0;
    for (const row of rows) if (live.has(Number(row.id))) bytes += Number(row.len);
    return bytes;
  }

  /** Bytes folded so far — the host's trigger compares against this. */
  get foldedBytes(): number {
    return this.#foldedAt;
  }

  /**
   * A label's nodes, as a relation.
   *
   * A graph has no tables, so the mapping is the one the schema document already
   * makes: an element type is a relation, and its property keys are columns. The
   * node id comes first, because two nodes can carry the same properties and a
   * peer that joins on them would otherwise be unable to tell them apart.
   *
   * The columns are the union of the properties the rows actually carry. That is
   * a sample, which the schema document deliberately refuses to do — but a
   * transfer has to know what it is transferring, and an undeclared element type
   * has no other source for its keys.
   */
  async relation(name: string, options: { limit: number }): Promise<RelationRows> {
    const limit = Math.max(1, Math.floor(options.limit));
    const escaped = name.replaceAll("`", "``");
    // A graph has two kinds of element type and both are relations, so which
    // one `name` is decides what it means. The schema document already says:
    // a relationship type is matched as relationships, anything else as nodes.
    const document = await this.schema({ graph: this.#id, counts: false });
    const elementTypes = document.element_types as {
      nodes: Array<{
        identifying_label: string;
        labels: string[];
        properties: Array<{ key: string; type: string }>;
      }>;
      relationships: Array<{ type: string; properties: Array<{ key: string; type: string }> }>;
    };
    const nodeType = elementTypes.nodes.find((type) => type.identifying_label === name);
    const isRelationship = elementTypes.relationships.some((type) => type.type === name);
    // A declared property is a column even when no row carries it yet: that is
    // what makes a graph writable through SQL, because a new property can only
    // be introduced by a write that already has somewhere to put it.
    const declared = isRelationship
      ? (elementTypes.relationships.find((type) => type.type === name)?.properties ?? [])
      : (nodeType?.properties ?? []);
    // An element type's labels are its identifying label plus every implied one,
    // and the engine enforces that a node carries all of them — so a node this
    // engine creates has to be created with the whole set.
    const nodeLabels = nodeType?.labels?.length ? nodeType.labels : [name];

    // The ends are returned as nodes and their ids read from the envelope: in
    // Cypher `a.id` is a *property* called `id`, not the element's own id, so
    // asking for it that way silently yields nulls. The relationship itself is
    // returned too, because its id is the only thing that identifies an edge —
    // two people can follow each other twice.
    const statement = isRelationship
      ? `MATCH (a)-[r:\`${escaped}\`]->(b) RETURN a, b, r LIMIT ${limit + 1}`
      : `MATCH (n:\`${escaped}\`) RETURN n LIMIT ${limit + 1}`;
    const result = await this.query(statement, null, { maxExecutionMs: RELATION_TIMEOUT_MS });
    if (result.error) throw new Error(result.error.message);

    const keys: string[] = [];
    const seen = new Set<string>();
    const flattened: Array<{ head: unknown[]; properties: Record<string, unknown> }> = [];
    for (const row of result.rows) {
      const element = (isRelationship ? row.r : row.n) as
        | { id?: unknown; properties?: Record<string, unknown> }
        | undefined;
      const properties = element?.properties ?? {};
      for (const key of Object.keys(properties)) {
        if (!seen.has(key)) {
          seen.add(key);
          keys.push(key);
        }
      }
      // A node is identified by its own id; a relationship by the two ends,
      // which is what makes it joinable to the nodes it connects.
      const source = row.a as { id?: unknown } | undefined;
      const target = row.b as { id?: unknown } | undefined;
      flattened.push({
        head: isRelationship
          ? [transferable(element?.id), transferable(source?.id), transferable(target?.id)]
          : [transferable(element?.id)],
        properties,
      });
    }

    for (const property of declared) if (!seen.has(property.key)) seen.add(property.key) && keys.push(property.key);

    const types = new Map<string, ReturnType<typeof relationTypeOf>>();
    for (const property of declared) types.set(property.key, relationTypeOf(property.type));
    for (const { properties } of flattened) {
      for (const key of keys) {
        const value = properties[key];
        if (value === null || value === undefined) continue;
        if (!types.has(key)) types.set(key, relationTypeOf(typeof value === "number" ? "float" : typeof value));
      }
    }

    const columns = [
      { name: "id", type: "integer" as const },
      ...(isRelationship
        ? [
            { name: "source", type: "integer" as const },
            { name: "target", type: "integer" as const },
          ]
        : []),
      ...keys.map((key) => ({ name: key, type: types.get(key) ?? "string" })),
    ];
    const rows = flattened
      .slice(0, limit)
      .map(({ head, properties }) => [...head, ...keys.map((key) => transferable(properties[key]))]);
    // A node's id is the engine's to assign: a row that has just been created
    // has no id until the peer writes it.
    return { name, columns, key: ["id"], generated: true, rows, truncated: flattened.length > limit };
  }

  /**
   * Apply a change set, in Cypher.
   *
   * This is the half that makes a graph writable through SQL: the host worked
   * out that a row was added, removed or changed, and only this engine knows
   * that "removed" on a node relation means `DETACH DELETE` and that a changed
   * row is a `SET` on the element with that id.
   *
   * Every statement binds its values, so a property that came from another
   * database cannot become Cypher.
   */
  async apply(
    name: string,
    columns: RelationRows["columns"],
    _key: string[],
    changes: RelationChanges,
  ): Promise<{ added: number; removed: number; changed: number }> {
    const escaped = name.replaceAll("`", "``");
    const document = await this.schema({ graph: this.#id, counts: false });
    const elementTypes = document.element_types as {
      nodes: Array<{
        identifying_label: string;
        labels: string[];
        properties: Array<{ key: string; type: string }>;
      }>;
      relationships: Array<{ type: string; properties: Array<{ key: string; type: string }> }>;
    };
    const relationshipType = elementTypes.relationships.find((type) => type.type === name);
    const isRelationship = relationshipType !== undefined;
    // A new node carries every label its element type implies, because the
    // engine enforces that a declared type's labels are all present.
    const nodeLabels =
      elementTypes.nodes.find((type) => type.identifying_label === name)?.labels ?? [name];

    // The declared type is what the value has to become. JSON cannot say
    // "22.0" — `22` and `22.0` serialise the same — so a FLOAT property would
    // arrive as an integer and fail the type constraint. The peer is the only
    // side that knows the declaration, so the coercion happens here.
    const declaredTypes = new Map(
      ((isRelationship ? relationshipType!.properties : elementTypes.nodes.find((type) => type.identifying_label === name)?.properties) ??
        []).map((property) => [property.key, property.type.toUpperCase()]),
    );
    const value = (column: string): string => {
      const parameter = `$${column}`;
      switch (declaredTypes.get(column)) {
        case "FLOAT":
        case "DOUBLE":
          return `toFloat(${parameter})`;
        case "INTEGER":
          return `toInteger(${parameter})`;
        case "STRING":
          return `toString(${parameter})`;
        case "BOOLEAN":
          return `toBoolean(${parameter})`;
        default:
          return parameter;
      }
    };

    const at = (column: string): number => columns.findIndex((c) => c.name === column);
    const properties = columns
      .map((column, index) => ({ column, index }))
      // `id`, `source` and `target` are the relation's identity, not the
      // element's properties: a node's id is the engine's to assign.
      .filter(({ column }) => !["id", "source", "target"].includes(column.name));
    const assignments = (row: unknown[]): Record<string, unknown> =>
      Object.fromEntries(properties.map(({ column, index }) => [column.name, row[index] ?? null]));
    const setOf = (variable: string): string =>
      properties.length === 0
        ? ""
        : " SET " +
          properties
            .map(({ column }) => `${variable}.\`${column.name.replaceAll("`", "``")}\` = ${value(column.name)}`)
            .join(", ");

    const run = async (statement: string, params: Record<string, unknown>): Promise<void> => {
      const result = await this.query(statement, JSON.stringify(params), {
        maxExecutionMs: RELATION_TIMEOUT_MS,
      });
      if (result.error) throw new Error(result.error.message);
    };

    for (const row of changes.added) {
      if (isRelationship) {
        const source = at("source");
        const target = at("target");
        await run(
          `MATCH (a), (b) WHERE id(a) = $source AND id(b) = $target ` +
            `CREATE (a)-[r:\`${escaped}\`]->(b)${setOf("r")}`,
          { ...assignments(row), source: row[source] ?? null, target: row[target] ?? null },
        );
      } else {
        const props = properties
          .map(({ column }) => `\`${column.name.replaceAll("`", "``")}\`: ${value(column.name)}`)
          .join(", ");
        const labels = nodeLabels.map((label) => `:\`${label.replaceAll("`", "``")}\``).join("");
        await run(`CREATE (n${labels} {${props}})`, assignments(row));
      }
    }

    for (const row of changes.changed) {
      const id = row[at("id")] ?? null;
      if (isRelationship) {
        await run(`MATCH ()-[r:\`${escaped}\`]->() WHERE id(r) = $id${setOf("r")}`, { ...assignments(row), id });
      } else {
        await run(`MATCH (n:\`${escaped}\`) WHERE id(n) = $id${setOf("n")}`, { ...assignments(row), id });
      }
    }

    for (const row of changes.removed) {
      const id = row[at("id")] ?? null;
      if (isRelationship) await run(`MATCH ()-[r:\`${escaped}\`]->() WHERE id(r) = $id DELETE r`, { id });
      else await run(`MATCH (n:\`${escaped}\`) WHERE id(n) = $id DETACH DELETE n`, { id });
    }

    return { added: changes.added.length, removed: changes.removed.length, changed: changes.changed.length };
  }

  async schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>> {
    const document = await readSchema(
      (cypher) => {
        this.#db.set_statement_timeout(5_000);
        try {
          return parseEnvelope(this.#db.execute(cypher, null));
        } finally {
          this.#db.set_statement_timeout(null);
        }
      },
      { graph: options.graph, counts: options.counts },
    );
    return { ...document, shape: "graph" };
  }

  async exportImage(): Promise<Uint8Array> {
    this.checkpoint();
    return exportImage(this.#storage.sql, this.#id).bytes;
  }

  async importImage(bytes: Uint8Array): Promise<void> {
    // The host closes the engine before calling this, so the restored chunks
    // cannot be written over by a handle that still points at the old ones.
    importImage(this.#storage.sql, bytes, (fn) => this.#storage.transactionSync(fn));
    this.#foldedAt = 0;
  }

  async close(): Promise<void> {
    try {
      this.#db.txCloseAll();
    } catch {
      // A trapped instance cannot close its transactions; dropping the handle
      // is all that is left, and the object is restarting anyway.
    }
  }
}

export { PREVIEW };
