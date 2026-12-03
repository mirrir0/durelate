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
    const relationships = (document.element_types as { relationships: Array<{ type: string }> }).relationships;
    const isRelationship = relationships.some((type) => type.type === name);

    // The ends are returned as nodes and their ids read from the envelope: in
    // Cypher `a.id` is a *property* called `id`, not the element's own id, so
    // asking for it that way silently yields nulls.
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
          ? [transferable(source?.id), transferable(target?.id)]
          : [transferable(element?.id)],
        properties,
      });
    }

    const types = new Map<string, ReturnType<typeof relationTypeOf>>();
    for (const { properties } of flattened) {
      for (const key of keys) {
        const value = properties[key];
        if (value === null || value === undefined) continue;
        if (!types.has(key)) types.set(key, relationTypeOf(typeof value === "number" ? "float" : typeof value));
      }
    }

    const columns = [
      ...(isRelationship
        ? [
            { name: "source", type: "integer" as const },
            { name: "target", type: "integer" as const },
          ]
        : [{ name: "id", type: "integer" as const }]),
      ...keys.map((key) => ({ name: key, type: types.get(key) ?? "string" })),
    ];
    const rows = flattened
      .slice(0, limit)
      .map(({ head, properties }) => [...head, ...keys.map((key) => transferable(properties[key]))]);
    return { name, columns, rows, truncated: flattened.length > limit };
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
