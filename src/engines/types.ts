/**
 * The engine contract.
 *
 * durelate is a host: it owns identity, credentials, caps, audit, snapshots,
 * the queue and the wire. An *engine* owns a query language and the bytes it
 * stores them in. This file is the only thing the host knows about one.
 *
 * The contract is **asynchronous**, and the queue is what makes that safe. An
 * engine may suspend mid-statement — PGlite's filesystem callbacks are promises,
 * so it does — and the host guarantees it will not interleave another engine
 * operation while it is suspended: every engine call runs on the object's one
 * queue. Single-writer is the queue's job, not the engine's.
 *
 * Adding an engine is therefore: implement this interface, register its
 * descriptor, and let the registry name it. Nothing above this line changes.
 */

/** What the wire accepts. One dialect per engine, for now. */
export type Dialect = "cypher" | "sqlite" | "postgres" | "duckdb";

/** The registry's `engine` column. Stable strings: they are in the API. */
export type EngineKind = "relate" | "pglite" | "sqlite" | "duckdb";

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
  /**
   * How a restore lands.
   *
   * `in-place` replaces the engine's own tables and is usable immediately.
   * `restart` cannot be: PGlite's wasm memory is not released by `close`, and a
   * second 64 MiB instance does not fit in the object, so the restored cluster
   * is loaded by the next isolate and the host restarts the object.
   */
  restore: "in-place" | "restart";
  /**
   * Whether another database's snapshot can be mounted beside this one.
   *
   * DuckDB is a multi-database engine: it can `ATTACH` a file and join across
   * both. The other engines have one store and no such verb, so the host
   * answers `501` rather than inventing one.
   */
  attach: boolean;
  /**
   * Whether this engine can join across *live* peer databases.
   *
   * Not the same question as {@link attach}. A mount is a copy: it is fetched,
   * written to, and sent back. Federation is a link — the rows a statement
   * reads come from the peer at the moment the statement runs, and a write goes
   * to the peer that owns them. DuckDB can hold a second catalog beside its own,
   * which is what makes that possible; the other engines have one store, so the
   * host answers `501`.
   */
  federate: boolean;
  /**
   * Whether the engine can serve quack, and attach a peer over it.
   *
   * A different question from {@link federate}, and a stronger answer. A
   * federated link copies rows in and applies a diff after the statement; a
   * quack peer is the other database's own catalog with its transaction manager
   * behind it, so a write happens there during the statement and a rollback
   * reaches it.
   */
  quack: boolean;
}

/**
 * The types a relation's columns may carry.
 *
 * A deliberately small set, because its job is to cross an engine boundary
 * without either side learning the other's type system. An engine that cannot
 * name a type says `string`, and a value that will not fit one is a bug in that
 * engine's mapping rather than a reason for this list to grow.
 */
export type RelationType = "string" | "integer" | "number" | "boolean" | "timestamp";

/**
 * What a statement did to a loaded relation, as rows in the relation's column
 * order. Defined with the host's federation logic; re-stated here so the engine
 * contract does not depend on it.
 */
export interface RelationChanges {
  added: unknown[][];
  removed: unknown[][];
  changed: unknown[][];
}

export interface RelationColumn {
  name: string;
  type: RelationType;
}

/**
 * A relation's rows, in the shape a peer can load into its own catalog.
 *
 * Rows are positional and follow `columns`, because the column order is the
 * only thing both sides are guaranteed to agree on.
 */
export interface RelationRows {
  name: string;
  columns: RelationColumn[];
  /**
   * The columns that identify a row, in the peer's own terms: a primary key, a
   * node id, the ends of a relationship.
   *
   * Empty means the relation has no identity, and a relation with no identity is
   * readable and not writable — a diff cannot tell an edited row from a removed
   * one and an inserted one, and guessing is how a write silently duplicates.
   */
  key: string[];
  /**
   * True when the peer assigns the key rather than the caller: a graph node's
   * id, an autoincrement column. A row may then arrive with no key at all, and
   * the loaded table must allow that.
   */
  generated?: boolean;
  rows: unknown[][];
  /** True when the peer stopped at its row limit rather than at the end. */
  truncated: boolean;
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
  query(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult>;

  /** A semicolon-separated script, one result per statement. */
  script(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult[]>;

  /** Open a managed transaction; returns the engine's own handle. */
  txBegin(readOnly: boolean, maxExecutionMs: number): Promise<string>;
  txQuery(txId: string, statement: string, params: string | null): Promise<EngineResult>;
  /** Commit; the engine's own envelope, so its bookmark survives. */
  txCommit(txId: string): Promise<EngineResult>;
  txRollback(txId: string): Promise<void>;
  txCloseAll(): Promise<void>;

  /**
   * Fold whatever the engine defers. A no-op is a valid answer: the SQL
   * engine's writes are already durable when `exec` returns.
   */
  checkpoint(): Promise<void>;

  /** Bytes the engine's store occupies. Drives `/info` and the fold trigger. */
  storageBytes(): Promise<number>;

  /** The engine's own schema, as a versioned document. */
  schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>>;

  /** The engine's own snapshot body. Opaque to the host; tagged by format. */
  exportImage(): Promise<Uint8Array>;

  /**
   * Replace the store with a snapshot body. The host has already closed the
   * engine and cleared its transaction registry, so this may assume no reader.
   */
  importImage(bytes: Uint8Array): Promise<void>;

  /**
   * Mount another database's snapshot beside this one, when `descriptor.attach`
   * is true. The bytes are always handed over by the host, never fetched here:
   * egress belongs to the host, which is where a permission check belongs too.
   */
  attach?(
    name: string,
    bytes: Uint8Array,
    options?: { readOnly?: boolean },
  ): Promise<{ name: string; tables: string[] }>;

  /**
   * Hand back the current bytes of an attachment, so they can be written to
   * whoever owns them. The host ships them; the engine never does.
   */
  flush?(name: string): Promise<Uint8Array>;

  /**
   * Attach another database as a live catalog over quack.
   *
   * Only where {@link quack} is set. A mount copies bytes; a federated catalog
   * holds rows this object was handed. A peer is the other object's own catalog,
   * so a statement here can write there, and a rollback reaches it.
   */
  peerAttach?(alias: string, url: string, token: string, headers?: Record<string, string>): Promise<void>;
  /**
   * Give this database a credential for a graph it can run Cypher against.
   *
   * Not an attachment: `cypher(url, statement)` is a table function, and the
   * graph it names runs the statement itself. The host hands over a credential
   * scoped to that URL, so the token stays out of the SQL and the graph that
   * owns the data decides what the statement may do.
   */
  peerCypher?(alias: string, url: string, token: string): Promise<void>;
  /** Drop a peer. Nothing is written back: the peer already has the writes. */
  peerDetach?(alias: string): Promise<void>;
  /** The peers currently attached, if the engine has any. */
  peers?(): { alias: string; kind?: "quack" | "cypher"; url?: string }[];
  /**
   * Answer one quack protocol request, returning the response bytes.
   *
   * The host carries the bytes and never parses them; the extension owns the
   * protocol and checks the peer's token itself.
   */
  quackHandle?(request: Uint8Array, peer: string, token: string): Promise<Uint8Array>;

  /** Unmount an attachment. Only meaningful where {@link attach} exists. */
  detach?(name: string): Promise<void>;

  /** The attachments currently mounted, if the engine has any. */
  attached?(): string[];

  /**
   * One relation's rows, for a peer that wants to join them.
   *
   * Every engine is a *source*: it has to be able to say what a named relation
   * contains, because another database may federate it. `limit` is the caller's
   * cap and the engine must honour it, reporting `truncated` rather than
   * silently stopping.
   */
  relation?(name: string, options: { limit: number }): Promise<RelationRows>;

  /**
   * Give the engine a catalog named `alias` that later statements can read.
   *
   * Only an engine that declares `federate` implements this, and only the host
   * calls it: the host decides which peers exist, the engine decides how to
   * hold one.
   */
  catalog?(alias: string): Promise<void>;

  /**
   * Replace `alias`.`relation` with these rows.
   *
   * Called before each statement that mentions the relation, so what a
   * statement reads is what the peer had when the statement started.
   */
  load?(alias: string, relation: RelationRows): Promise<void>;

  /** Drop a catalog and everything the host loaded into it. */
  unload?(alias: string): Promise<void>;

  /**
   * Re-read a loaded relation, so the host can see what a statement changed.
   *
   * Returns rows positionally, in the order of the columns it was loaded with.
   */
  loaded?(alias: string, relation: { name: string; columns: RelationColumn[] }): Promise<unknown[][]>;

  /**
   * Apply a change set to this engine's own relation.
   *
   * The peer's side of a federated write: the host worked out what changed, and
   * the engine — which is the only thing that knows its dialect — turns that
   * into statements. A `relate` engine turns an `UPDATE` on a node relation into
   * `MATCH … SET`, which is why the host never has to learn Cypher.
   */
  apply?(
    name: string,
    columns: RelationColumn[],
    key: string[],
    changes: RelationChanges,
  ): Promise<{ added: number; removed: number; changed: number }>;

  /** Drop every handle. The host may then delete the underlying storage. */
  close(): Promise<void>;
}

/** Every engine the host can open, by registry name. */
export const ENGINE_KINDS: readonly EngineKind[] = ["relate", "pglite", "sqlite", "duckdb"];

export const isEngineKind = (value: unknown): value is EngineKind =>
  typeof value === "string" && (ENGINE_KINDS as readonly string[]).includes(value);

/** The default for a graph created without one: the wire's original engine. */
export const DEFAULT_ENGINE: EngineKind = "relate";

/** The dialect a kind speaks, without opening it. */
export const dialectOf = (kind: EngineKind): Dialect =>
  kind === "sqlite"
    ? "sqlite"
    : kind === "pglite"
      ? "postgres"
      : kind === "duckdb"
        ? "duckdb"
        : "cypher";
