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
import { exportImage, importImage } from "../image.ts";
import { openGraph, parseEnvelope, type RelateDb } from "../relate.ts";
import { readSchema } from "../schema.ts";
import type { ShimStorage } from "../opfs-shim.ts";
import { ENGINE_VERSION, type WireEnvelope } from "../wire.ts";
import type {
  EngineDescriptor,
  EngineResult,
  GraphEngine,
  QueryOptions,
  SourceDocumentBase,
} from "./types.ts";

const PREVIEW = "ontology";

export const RELATE: EngineDescriptor = {
  kind: "relate",
  dialect: "cypher",
  version: `relate ${ENGINE_VERSION}`,
  snapshotFormat: "DRLI1",
  transactions: true,
  restore: "in-place",
  // Relate is one graph per store; there is no second store to mount.
  attach: false,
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
