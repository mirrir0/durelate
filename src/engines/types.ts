/**
 * The engine contract.
 *
 * durelate is a host: it owns identity, credentials, caps, audit, snapshots,
 * the queue and the wire. An *engine* owns a query language and the bytes it
 * stores them in. This file is the only thing the host knows about one.
 *
 * The contract is deliberately **synchronous**, and that is the load-bearing
 * decision. A Durable Object's storage is synchronous (`ctx.storage.sql`), a
 * request must not interleave with itself while a statement runs, and every
 * engine hosted so far (Relate's wasm build, the object's own SQLite) is a
 * synchronous library. An engine that needs to `await` mid-query cannot be
 * hosted here — it needs its own Worker in front of an execution context the
 * runtime can terminate, because there is no way to keep a DO's single-writer
 * guarantee across a suspension point.
 *
 * Adding an engine is therefore: implement this interface, register its
 * descriptor, and let the registry name it. Nothing above this line changes.
 */

/** What the wire accepts. One dialect per engine, for now. */
export type Dialect = "cypher" | "sql";

/** The registry's `engine` column. Stable strings: they are in the API. */
export type EngineKind = "relate" | "sqlite";

export interface EngineDescriptor {
  kind: EngineKind;
  /** The statement language `POST /db/{id}/query/v2` accepts for this graph. */
  dialect: Dialect;
  /** Human-readable engine build, cited by `/schema` and discovery. */
  version: string;
  /** The snapshot body's format tag (`DRLI1`, `SQLITE1`). */
  snapshotFormat: string;
  /**
   * Whether the engine can hold a transaction open across requests.
   *
   * A host cannot impose this: a Durable Object's storage refuses explicit
   * `BEGIN`/`SAVEPOINT` and offers only a synchronous callback, so an engine
   * whose storage is the object's own cannot keep a transaction open while an
   * HTTP request returns. The capability is declared, and the host answers
   * `501` for a graph that does not have it.
   */
  transactions: boolean;
}

export interface EngineError {
  /** The engine's own classification, passed through verbatim. */
  code: string;
  /** Already redacted by the engine; never a host path or an internal stage. */
  message: string;
  gqlStatus?: string;
  stage?: string;
  retryable?: boolean;
}

/**
 * One statement's outcome, in the shape the wire has always published.
 *
 * A failure is *data*: `error` set, `rows` empty, no exception. Only a broken
 * invariant — a trap, a corrupt store — may throw, and the host treats that as
 * a 5xx.
 */
export interface EngineResult {
  columns: string[];
  columnTypes?: string[];
  rows: Array<Record<string, unknown>>;
  stats: Record<string, number>;
  notifications?: unknown[];
  elapsed_ms?: number;
  plan?: unknown;
  bookmark?: string | null;
  error: EngineError | null;
}

export interface QueryOptions {
  /** Statement budget in milliseconds. Advisory where the host clock freezes. */
  maxExecutionMs?: number;
  /** Refuse writes at the engine, not only in the host. */
  readOnly?: boolean;
}

/**
 * The schema document's shape. A graph engine publishes element types; a
 * relational engine publishes tables. Both carry the same envelope — `shape`,
 * `version`, `engine`, `declared` — so a consumer can branch once and then
 * read the body it understands.
 */
export interface SourceDocumentBase {
  shape: "graph" | "relational";
  /** sha256 over the schema-bearing parts; the document's content hash. */
  version: string;
  /** `{ name, version }`, so a consumer can name the engine it is reading. */
  engine: { name: string; version: string };
  counts?: Record<string, number>;
}

export interface GraphEngine {
  readonly descriptor: EngineDescriptor;

  /** One statement. */
  query(statement: string, params: string | null, options: QueryOptions): EngineResult;

  /** A semicolon-separated script, one result per statement. */
  script(statement: string, params: string | null, options: QueryOptions): EngineResult[];

  /** Open a managed transaction; returns the engine's own handle. */
  txBegin(readOnly: boolean, maxExecutionMs: number): string;
  txQuery(txId: string, statement: string, params: string | null): EngineResult;
  /** Commit; the engine's own envelope, so its bookmark survives. */
  txCommit(txId: string): EngineResult;
  txRollback(txId: string): void;
  txCloseAll(): void;

  /**
   * Fold whatever the engine defers. A no-op is a valid answer: the SQL
   * engine's writes are already durable when `exec` returns.
   */
  checkpoint(): void;

  /** Bytes the engine's store occupies. Drives `/info` and the fold trigger. */
  storageBytes(): number;

  /** The engine's own schema, as a versioned document. */
  schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>>;

  /** The engine's own snapshot body. Opaque to the host; tagged by format. */
  exportImage(): Uint8Array;

  /**
   * Replace the store with a snapshot body. The host has already closed the
   * engine and cleared its transaction registry, so this may assume no reader.
   */
  importImage(bytes: Uint8Array): void;

  /** Drop every handle. The host may then delete the underlying storage. */
  close(): void;
}

/** Every engine the host can open, by registry name. */
export const ENGINE_KINDS: readonly EngineKind[] = ["relate", "sqlite"];

export const isEngineKind = (value: unknown): value is EngineKind =>
  typeof value === "string" && (ENGINE_KINDS as readonly string[]).includes(value);

/** The default for a graph created without one: the wire's original engine. */
export const DEFAULT_ENGINE: EngineKind = "relate";

/** The dialect a kind speaks, without opening it. */
export const dialectOf = (kind: EngineKind): Dialect => (kind === "sqlite" ? "sql" : "cypher");
