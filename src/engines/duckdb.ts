/**
 * DuckDB, behind the engine contract.
 *
 * The wasm module is instantiated in-thread — no Web Worker, no fetch for the
 * binary — and driven through DuckDB's own C API. Everything the host has to
 * add is durability: DuckDB writes to a file, and a file here is a map of bytes
 * in the object's SQLite.
 *
 * Three things are worth knowing before reading the code.
 *
 * **Direct IO is what makes a snapshot a snapshot.** With DuckDB's page buffer
 * in the way, a checkpoint writes its data blocks and then loses the header
 * block in a cached frame that `duckdb_web_flush_files` never writes back, so
 * the file on disk still describes the database as it was when it was opened.
 * With `useDirectIO`, every write lands in the map behind the filesystem shim
 * and the map *is* the file.
 *
 * **Parameters are bound, not interpolated.** `query` runs a prepared statement
 * whenever the caller supplied parameters, so a string value cannot end a
 * literal. A database host that pastes values into SQL is a database host that
 * gets dropped.
 *
 * **A snapshot is one file, and an attachment is not part of it.** `DUCKDB1`
 * holds the database file only: shipping the write-ahead log sends a restored
 * database down a replay path that ends in `Aborted()`. Attached databases are
 * inputs — another graph's snapshot, mounted read-only — so they are never
 * written into this graph's snapshot.
 */

import { tableFromIPC } from "apache-arrow";
import { DuckDB, DuckDBError } from "../duckdb-wasm/bindings.ts";
import {
  DUCKDB_DIALECT,
  columnsLiteral,
  duckdbTypeOf,
  encodeCsv,
  isLinkName,
  relationTypeOf,
  sqlChanges,
  transferable,
} from "../federation.ts";
import { hasWriteKeyword, splitStatements, type SqlStorage } from "./sqlite.ts";
import type {
  EngineDescriptor,
  EngineError,
  EngineResult,
  GraphEngine,
  QueryOptions,
  RelationChanges,
  RelationRows,
  SourceDocumentBase,
} from "./types.ts";

export const DUCKDB: EngineDescriptor = {
  kind: "duckdb",
  dialect: "duckdb",
  version: "duckdb 2.0.1 (wasm)",
  snapshotFormat: "DUCKDB1",
  // DuckDB has real transactions, and the connection stays open between
  // requests, so `BEGIN` … `COMMIT` across two HTTP calls works.
  transactions: true,
  // The module's linear memory is reused rather than replaced: a restore drops
  // the connection and the file images and opens the new image in the same
  // instance, which is what PGlite cannot do.
  restore: "in-place",
  attach: true,
  federate: true,
  // A peer is the other database's own catalog, reachable through quack, so a
  // write here lands there during the statement rather than as a diff afterwards.
  quack: true,
};

/** The name DuckDB opens the graph's own file under. Constant across graphs. */
const DATABASE_FILE = "durelate.duckdb";

/** Bytes per stored chunk. One row per chunk keeps a fold off the row budget. */
const CHUNK_BYTES = 128 * 1024;

const FILES_SQL = `CREATE TABLE IF NOT EXISTS duckdb_files (
  name TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  chunks INTEGER NOT NULL
)`;

const CHUNKS_SQL = `CREATE TABLE IF NOT EXISTS duckdb_chunks (
  name TEXT NOT NULL,
  idx INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (name, idx)
)`;

/** A blob survives JSON as hex, tagged so it cannot be mistaken for text. */
const BLOB_TAG = "$blob";

const encodeValue = (value: unknown): unknown => {
  if (value instanceof Uint8Array) {
    return { [BLOB_TAG]: [...value].map((b) => b.toString(16).padStart(2, "0")).join("") };
  }
  if (value instanceof ArrayBuffer) return encodeValue(new Uint8Array(value));
  if (typeof value === "bigint") {
    // JSON has no bigint. Anything past 2^53 is a number the caller should see
    // exactly, so it travels as a string rather than as a rounded double.
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  return value ?? null;
};

/**
 * A Decimal column, decoded.
 *
 * apache-arrow hands back a `DecimalBigNum`, whose `toJSON` is a *quoted*
 * string — so `sum(n)` over integers, which DuckDB types as `DECIMAL(38,0)`,
 * arrived at the wire as `"1500"` with the quotes inside it. `String()` on the
 * value is the exact decimal, so the fix is to read it that way and keep a
 * number only when the round trip is lossless.
 */
const decimalValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return null;
  const text = String(value);
  const asNumber = Number(text);
  return Number.isFinite(asNumber) && String(asNumber) === text ? asNumber : text;
};

/** DuckDB's message, classified. The engine has no SQLSTATE to hand us. */
export function classify(message: string): EngineError {
  const text = message.replace(/^Error:\s*/, "");
  // DuckDB refuses a write through a `READ_ONLY` attachment in the parser,
  // because the database is not writable and the statement can never be valid.
  // It is a permission answer, not a syntax one, and the caller should see it
  // that way.
  if (/read[-_ ]only/i.test(text)) {
    return { code: "DuckDB.Permission.ReadOnly", message: text };
  }
  if (/Catalog Error/i.test(text)) return { code: "DuckDB.Catalog.Invalid", message: text };
  if (/Parser Error|syntax error/i.test(text)) return { code: "DuckDB.Parser.Syntax", message: text };
  if (/Binder Error/i.test(text)) return { code: "DuckDB.Binder.Invalid", message: text };
  if (/Conversion Error/i.test(text)) return { code: "DuckDB.Conversion.Invalid", message: text };
  if (/Constraint Error|Constraint failed/i.test(text)) {
    return { code: "DuckDB.Constraint.Violation", message: text };
  }
  if (/TransactionContext Error|transaction is aborted/i.test(text)) {
    return { code: "DuckDB.Transaction.Failed", message: text };
  }
  if (/Permission Error/i.test(text)) return { code: "DuckDB.Permission.Denied", message: text };
  if (/Out of Memory|OutOfMemory/i.test(text)) {
    return { code: "DuckDB.Resource.OutOfMemory", message: text, retryable: true };
  }
  if (/IO Error/i.test(text)) return { code: "DuckDB.IO.Failed", message: text, retryable: true };
  return { code: "DuckDB.Error.General", message: text };
}

/**
 * The snapshot container: a magic tag, a file count, then `name, bytes` pairs.
 *
 * A length-prefixed binary body rather than JSON with base64, because a
 * database file is the one thing in this system that is actually large and
 * base64 would spend a third of the budget inflating it.
 */
const MAGIC = "DUCKDB1\u0000";

export function encodeImage(files: Record<string, Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const names = Object.keys(files);
  const header = encoder.encode(MAGIC);
  let size = header.byteLength + 4;
  for (const name of names) {
    size += 2 + encoder.encode(name).byteLength + 4 + files[name]!.byteLength;
  }
  const out = new Uint8Array(size);
  out.set(header, 0);
  const view = new DataView(out.buffer);
  let at = header.byteLength;
  view.setUint32(at, names.length, true);
  at += 4;
  for (const name of names) {
    const nameBytes = encoder.encode(name);
    view.setUint16(at, nameBytes.byteLength, true);
    at += 2;
    out.set(nameBytes, at);
    at += nameBytes.byteLength;
    const bytes = files[name]!;
    view.setUint32(at, bytes.byteLength, true);
    at += 4;
    out.set(bytes, at);
    at += bytes.byteLength;
  }
  return out;
}

export function decodeImage(bytes: Uint8Array): Record<string, Uint8Array> {
  const decoder = new TextDecoder();
  const header = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (header !== MAGIC) {
    throw new Error(`unsupported snapshot format ${JSON.stringify(header.replace(/\u0000/g, ""))}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = MAGIC.length;
  const count = view.getUint32(at, true);
  at += 4;
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < count; i += 1) {
    const nameLength = view.getUint16(at, true);
    at += 2;
    const name = decoder.decode(bytes.subarray(at, at + nameLength));
    at += nameLength;
    const size = view.getUint32(at, true);
    at += 4;
    files[name] = bytes.subarray(at, at + size);
    at += size;
  }
  return files;
}

/** Arrow IPC → the wire's row objects. */
export function decodeArrow(ipc: Uint8Array): {
  columns: string[];
  columnTypes: string[];
  rows: Array<Record<string, unknown>>;
} {
  if (ipc.byteLength === 0) return { columns: [], columnTypes: [], rows: [] };
  const table = tableFromIPC(ipc);
  const columns = table.schema.fields.map((field) => field.name);
  const columnTypes = table.schema.fields.map((field) => String(field.type));
  const decimals = columnTypes.map((type) => type.startsWith("Decimal"));
  const rows: Array<Record<string, unknown>> = [];
  for (const row of table) {
    const out: Record<string, unknown> = {};
    for (const [index, column] of columns.entries()) {
      out[column] = decimals[index] ? decimalValue(row[column]) : encodeValue(row[column]);
    }
    rows.push(out);
  }
  return { columns, columnTypes, rows };
}

/**
 * An attached database's alias: a SQL identifier and a file name at once.
 *
 * Validated, not repaired. A caller who asks for `alpha-ro` and silently gets
 * `alpha_ro` writes SQL against a name that does not exist, and the failure
 * surfaces far from the mount that caused it — so the mount is where it fails.
 */
export function aliasFor(name: string): string {
  const alias = name.toLowerCase();
  if (!/^[a-z_][a-z0-9_]*$/.test(alias)) {
    throw new Error(
      `duckdb: ${JSON.stringify(name)} is not a usable alias: it must be a SQL identifier ` +
        `(a letter or underscore, then letters, digits or underscores)`,
    );
  }
  if (alias === DATABASE_FILE.replace(".duckdb", "")) {
    throw new Error(`duckdb: ${JSON.stringify(name)} is this database's own name`);
  }
  return alias;
}

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

export class DuckdbEngine implements GraphEngine {
  readonly descriptor = DUCKDB;

  #sql: SqlStorage;
  #db?: DuckDB;
  #opening?: Promise<DuckDB>;
  #txs = new Map<string, { readOnly: boolean }>();
  #seq = 0;
  /** Alias → the file it was mounted from, and whether it may be written. */
  #attached = new Map<string, { path: string; readOnly: boolean }>();
  /**
   * Aliases with an in-memory catalog attached for federation.
   *
   * Separate from {@link #attached} on purpose. A mount is a file — it has
   * bytes, it can be written back, and it survives as a snapshot. A federated
   * catalog is a schema this object created to hold rows it was handed, and it
   * must never reach a snapshot or a fold: the peer owns the data.
   */
  #catalogs = new Set<string>();
  /**
   * Aliases attached over quack, and the token each one expects.
   *
   * A third kind of link, and the only writable one. A mount is a copy: bytes
   * arrive, work happens, bytes go back. A federated catalog holds rows this
   * object was handed, read-only. A quack peer is the peer's own catalog, with a
   * transaction manager behind it, so a write lands there during the statement.
   */
  #peers = new Map<string, { token: string }>();
  /**
   * Graphs this database may run Cypher against, by alias.
   *
   * A cypher peer is not an attachment: `cypher(url, statement)` is a table
   * function, and the graph it names runs the statement itself. What is held
   * here is the URL, so `peers()` can list it; the credential lives in a DuckDB
   * secret scoped to that URL, which is why it never appears in a statement.
   */
  #cyphers = new Map<string, { url: string }>();
  #scratch = 0;

  private constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  static async open(storage: { sql: SqlStorage }, _id: string): Promise<DuckdbEngine> {
    const engine = new DuckdbEngine(storage.sql);
    await engine.#ensure();
    return engine;
  }

  // --- lifecycle -----------------------------------------------------------

  async #ensure(): Promise<DuckDB> {
    if (this.#db) return this.#db;
    this.#opening ??= this.#open();
    try {
      this.#db = await this.#opening;
      return this.#db;
    } finally {
      this.#opening = undefined;
    }
  }

  async #open(): Promise<DuckDB> {
    this.#drain(FILES_SQL);
    this.#drain(CHUNKS_SQL);

    const db = await DuckDB.create();
    const stored = this.#storedFiles();
    // No stored image means a new graph: `Files.open` seeds it from the blank
    // database vendored at build time, which is the only way to get a valid
    // DuckDB file without a writable create path.
    if (stored.size > 0) db.restore(Object.fromEntries(stored));
    db.open(DATABASE_FILE);
    return db;
  }

  /** Run a statement and always drain its cursor. */
  #drain(query: string, ...bindings: unknown[]): void {
    this.#sql.exec(query, ...bindings).toArray();
  }

  #storedFiles(): Map<string, Uint8Array> {
    const files = new Map<string, Uint8Array>();
    for (const row of this.#sql.exec(`SELECT name, size FROM duckdb_files`).toArray()) {
      const name = String(row.name);
      const size = Number(row.size);
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of this.#sql
        .exec(`SELECT bytes FROM duckdb_chunks WHERE name = ? ORDER BY idx`, name)
        .toArray()) {
        const part = chunk.bytes instanceof ArrayBuffer ? new Uint8Array(chunk.bytes) : (chunk.bytes as Uint8Array);
        const length = Math.min(part.byteLength, size - at);
        bytes.set(part.subarray(0, length), at);
        at += length;
      }
      files.set(name, bytes);
    }
    return files;
  }

  #persist(files: Record<string, Uint8Array>): void {
    this.#drain(`DELETE FROM duckdb_chunks`);
    this.#drain(`DELETE FROM duckdb_files`);
    for (const [name, bytes] of Object.entries(files)) {
      const chunks = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_BYTES));
      this.#drain(`INSERT INTO duckdb_files (name, size, chunks) VALUES (?, ?, ?)`, name, bytes.byteLength, chunks);
      for (let index = 0; index < chunks; index += 1) {
        const start = index * CHUNK_BYTES;
        const part = bytes.slice(start, Math.min(start + CHUNK_BYTES, bytes.byteLength));
        this.#drain(`INSERT INTO duckdb_chunks (name, idx, bytes) VALUES (?, ?, ?)`, name, index, part);
      }
    }
  }

  // --- statements ----------------------------------------------------------

  async query(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult> {
    if (options.readOnly === true && hasWriteKeyword(statement)) return refused(statement);
    return await this.#run(statement, params);
  }

  /**
   * Whether this statement can reach another object over quack.
   *
   * Such a statement must run on the entry point that may suspend: the transport
   * blocks on a peer's response, and only a JSPI-wrapped export may do that. The
   * test is deliberately blunt — with a peer attached, every statement takes the
   * asynchronous path, because a `COMMIT` has to be able to flush a remote write
   * and a plain `BEGIN` is what starts one.
   */
  #reachesPeer(statement: string): boolean {
    // A statement that names a peer, or any statement at all once one is
    // attached: the network call happens inside the engine, so the host cannot
    // see which statement will make it.
    return statement.includes("quack:") || this.#peers.size > 0 || this.#cyphers.size > 0;
  }

  async script(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult[]> {
    const results: EngineResult[] = [];
    for (const one of splitStatements(statement)) {
      results.push(await this.query(one, params, options));
    }
    return results;
  }

  /** SQL parameters are positional, so `params` must be an array. */
  #bindings(params: string | null): unknown[] {
    if (params === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(params);
    } catch {
      throw new Error("sql params must be a JSON array");
    }
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) throw new Error("sql params must be a JSON array of positional values");
    return parsed;
  }

  async #run(statement: string, params: string | null, options: { fold?: boolean } = {}): Promise<EngineResult> {
    const started = Date.now();
    try {
      const db = await this.#ensure();
      const values = this.#bindings(params);
      // A statement that may reach a peer goes through the suspending entry point;
      // everything else stays on the synchronous one, which is faster and cannot
      // fail for a reason that only a network statement has.
      const ipc =
        values.length > 0
          ? this.#prepared(db, statement, values)
          : this.#reachesPeer(statement)
            ? await db.queryAsync(statement)
            : db.query(statement);
      const decoded = decodeArrow(ipc);
      // A statement that returns must already be durable. DuckDB's own write
      // path ends in an in-memory file image, and an object that is evicted
      // takes that image with it — so a write is folded here rather than left
      // to a budget that a restart does not respect.
      // A statement against a federated catalog writes to an in-memory database
      // that no snapshot holds, so folding for it would checkpoint this graph's
      // own file for nothing.
      if (options.fold !== false && hasWriteKeyword(statement)) this.#fold(db);
      return {
        columns: decoded.columns,
        columnTypes: decoded.columnTypes,
        rows: decoded.rows,
        stats: { rows_read: decoded.rows.length },
        elapsed_ms: Date.now() - started,
        error: null,
      };
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      return {
        columns: [],
        rows: [],
        stats: {},
        elapsed_ms: Date.now() - started,
        error: error instanceof DuckDBError ? classify(message) : { code: "DuckDB.Host.Failed", message },
      };
    }
  }

  /** Checkpoint and store the file image. Refused while a transaction is open. */
  #fold(db: DuckDB): void {
    if (this.#txs.size > 0) return;
    try {
      this.#persist(db.snapshot());
    } catch {
      // A checkpoint cannot run inside a transaction, and a statement that
      // could not be folded will be folded by the next one that can.
    }
  }

  #prepared(db: DuckDB, statement: string, values: unknown[]): Uint8Array {
    const id = db.prepare(statement);
    try {
      return db.runPrepared(id, values);
    } finally {
      db.closePrepared(id);
    }
  }

  /** Row objects from a statement this engine ran itself. */
  async #rows(statement: string): Promise<Array<Record<string, unknown>>> {
    const result = await this.#run(statement, null);
    if (result.error) throw new Error(result.error.message);
    return result.rows;
  }

  // --- transactions --------------------------------------------------------

  async txBegin(readOnly: boolean, _maxExecutionMs: number): Promise<string> {
    const result = await this.#run("BEGIN TRANSACTION", null);
    if (result.error) throw new Error(result.error.message);
    const id = `duckdb_tx_${++this.#seq}`;
    this.#txs.set(id, { readOnly });
    return id;
  }

  async txQuery(txId: string, statement: string, params: string | null): Promise<EngineResult> {
    const entry = this.#txs.get(txId);
    if (!entry) return { ...empty(), error: { code: "DuckDB.Transaction.Missing", message: `no open transaction ${txId}` } };
    if (entry.readOnly && hasWriteKeyword(statement)) return refused(statement);
    return await this.#run(statement, params);
  }

  async txCommit(txId: string): Promise<EngineResult> {
    if (!this.#txs.delete(txId)) {
      return { ...empty(), error: { code: "DuckDB.Transaction.Missing", message: `no open transaction ${txId}` } };
    }
    const committed = await this.#run("COMMIT", null);
    // The writes of a committed transaction become durable here, once, rather
    // than once per statement inside it.
    if (!committed.error && this.#db) this.#fold(this.#db);
    return committed;
  }

  async txRollback(txId: string): Promise<void> {
    if (!this.#txs.delete(txId)) return;
    await this.#run("ROLLBACK", null);
  }

  async txCloseAll(): Promise<void> {
    for (const id of [...this.#txs.keys()]) await this.txRollback(id);
  }

  // --- durability ----------------------------------------------------------

  /**
   * Fold the log into the database file and store it.
   *
   * `snapshot()` checkpoints first, so the result is one file with an empty
   * log. A checkpoint is refused while a transaction is open; there is nothing
   * to fold in that case, so the refusal is not an error.
   */
  async checkpoint(): Promise<void> {
    const db = this.#db;
    if (!db) return;
    this.#fold(db);
  }

  async storageBytes(): Promise<number> {
    const row = this.#sql.exec(`SELECT COALESCE(SUM(size), 0) AS bytes FROM duckdb_files`).toArray()[0] as
      | { bytes?: number }
      | undefined;
    return Number(row?.bytes ?? 0);
  }

  async exportImage(): Promise<Uint8Array> {
    const db = await this.#ensure();
    // The live file, not the last folded one: an export is the database as it
    // is now, and `snapshot` checkpoints before reading.
    return encodeImage(db.snapshot());
  }

  async importImage(bytes: Uint8Array): Promise<void> {
    const files = decodeImage(bytes);
    this.#persist(files);
    this.#db?.reset();
    this.#db = undefined;
    this.#attached.clear();
    this.#txs.clear();
  }

  // --- attachment ----------------------------------------------------------

  /**
   * Mount another database's snapshot beside this one, read-only.
   *
   * The bytes arrive from the host, which is the only part of the system that
   * may reach the network — so this is where "two databases talking" actually
   * happens: a file appears in the filesystem shim, and DuckDB attaches it like
   * any other. Writes to an attached database abort, so it is a query-time
   * join and not a second writer.
   */
  async attach(
    name: string,
    bytes: Uint8Array,
    options: { readOnly?: boolean } = {},
  ): Promise<{ name: string; tables: string[] }> {
    const alias = aliasFor(name);
    if (this.#attached.has(alias)) throw new Error(`duckdb: ${alias} is already attached`);
    const files = decodeImage(bytes);
    const names = Object.keys(files);
    if (names.length !== 1) {
      throw new Error(`a duckdb snapshot holds one database file; this one holds ${names.length}`);
    }
    const readOnly = options.readOnly !== false;
    const path = `${alias}.duckdb`;
    const db = await this.#ensure();
    db.restore({ [path]: files[names[0]!]! });
    // Without `READ_ONLY` DuckDB opens the attached file for writing, and the
    // writes land in this host's map like any other file's — which is what
    // `flush` then hands back to the graph that owns it.
    // `io_mode DIRECT_IO` per attachment, not just for the main database: DuckDB
    // 2.0 made direct IO an ATTACH option, so an attached database otherwise
    // buffers its writes in a page cache that `flush` cannot read back.
    const attachOptions = [readOnly ? "READ_ONLY" : "", "io_mode DIRECT_IO"].filter(Boolean).join(", ");
    const attached = await this.#run(
      `ATTACH '${path}' AS ${quoteIdent(alias)} (${attachOptions})`,
      null,
    );
    if (attached.error) {
      db.forget(path);
      throw new Error(attached.error.message);
    }
    this.#attached.set(alias, { path, readOnly });
    const tables = (await this.#rows(`SELECT table_name FROM duckdb_tables() WHERE database_name = '${alias}' ORDER BY table_name`))
      .map((row) => String(row.table_name));
    return { name: alias, tables };
  }

  async detach(name: string): Promise<void> {
    const alias = aliasFor(name);
    const entry = this.#attached.get(alias);
    if (!entry) throw new Error(`duckdb: no attached database named ${alias}`);
    const result = await this.#run(`DETACH ${quoteIdent(alias)}`, null);
    if (result.error) throw new Error(result.error.message);
    this.#attached.delete(alias);
    this.#db?.forget(entry.path);
  }

  /**
   * The attachment's bytes as they are now, for handing back to its owner.
   *
   * A checkpoint first, so the write-ahead log is folded into the file and the
   * bytes are the database rather than the database plus a log that a reader
   * would refuse to replay.
   */
  async flush(name: string): Promise<Uint8Array> {
    const alias = aliasFor(name);
    const entry = this.#attached.get(alias);
    if (!entry) throw new Error(`duckdb: no attached database named ${alias}`);
    if (entry.readOnly) {
      throw new Error(`duckdb: ${alias} is mounted read-only, so there is nothing to write back`);
    }
    const db = await this.#ensure();
    const checkpoint = await this.#run(`CHECKPOINT ${quoteIdent(alias)}`, null);
    if (checkpoint.error) throw new Error(checkpoint.error.message);
    db.flush();
    const image = db.image(entry.path);
    if (!image) throw new Error(`duckdb: no bytes are held for ${entry.path}`);
    // Named as the *receiver's* database file, not as the mount: a snapshot is
    // "a database", and the graph that loads it stores it as its own primary.
    // Shipping `peer.duckdb` would leave the receiver holding a file it never
    // opens, and it would come back up as a blank database.
    return encodeImage({ [DATABASE_FILE]: image });
  }

  /** The aliases currently mounted. */
  attached(): string[] {
    return [...this.#attached.keys()];
  }

  // --- federation ----------------------------------------------------------

  /**
   * One relation's rows, for a peer that wants to join them.
   *
   * DuckDB's own tables are relations like any other engine's, so a graph can
   * federate another DuckDB graph without a snapshot — which is the difference
   * between this and `attach`.
   */
  async relation(name: string, options: { limit: number }): Promise<RelationRows> {
    if (!isLinkName(name)) throw new Error(`duckdb: ${JSON.stringify(name)} is not a relation name`);
    const limit = Math.max(1, Math.floor(options.limit));
    const result = await this.#run(`SELECT * FROM ${quoteIdent(name)} LIMIT ${limit + 1}`, null, {
      fold: false,
    });
    if (result.error) throw new Error(result.error.message);
    const columns = result.columns.map((column, index) => ({
      name: column,
      type: relationTypeOf(result.columnTypes?.[index]),
    }));
    const rows = result.rows
      .slice(0, limit)
      .map((row) => columns.map((column) => transferable(row[column.name])));
    const keys = await this.#rows(
      `SELECT constraint_column_names FROM duckdb_constraints()
        WHERE constraint_type = 'PRIMARY KEY' AND table_name = '${name.replaceAll("'", "''")}'`,
    );
    const key = Array.isArray(keys[0]?.constraint_column_names)
      ? (keys[0]!.constraint_column_names as unknown[]).map(String)
      : [];
    return { name, columns, key, rows, truncated: result.rows.length > limit };
  }

  /** Re-read a loaded relation, in the column order it was loaded with. */
  async loaded(alias: string, relation: { name: string; columns: RelationRows["columns"] }): Promise<unknown[][]> {
    const name = aliasFor(alias);
    const projection = relation.columns.map((column) => quoteIdent(column.name)).join(", ");
    const result = await this.#run(
      `SELECT ${projection} FROM ${quoteIdent(name)}.${quoteIdent(relation.name)}`,
      null,
      { fold: false },
    );
    if (result.error) throw new Error(result.error.message);
    return result.rows.map((row) => relation.columns.map((column) => transferable(row[column.name])));
  }

  /** Apply a change set to this database's own tables. */
  async apply(
    name: string,
    columns: RelationRows["columns"],
    key: string[],
    changes: RelationChanges,
  ): Promise<{ added: number; removed: number; changed: number }> {
    const plan = sqlChanges(DUCKDB_DIALECT, { name, columns, key }, changes);
    for (const { statement, params } of plan) {
      const result = await this.#run(statement, JSON.stringify(params));
      if (result.error) throw new Error(result.error.message);
    }
    return { added: changes.added.length, removed: changes.removed.length, changed: changes.changed.length };
  }

  /**
   * Attach an empty in-memory catalog named `alias`.
   *
   * `ATTACH ':memory:'` rather than a schema in this database: a schema would
   * write to the graph's own file, so every federated statement would checkpoint
   * a database that did not change. An attached in-memory catalog has a real
   * catalog, so `alias.relation` resolves the way a caller expects, and it
   * leaves no trace in the file at all.
   */
  async catalog(alias: string): Promise<void> {
    const name = aliasFor(alias);
    if (this.#catalogs.has(name)) return;
    const result = await this.#run(`ATTACH ':memory:' AS ${quoteIdent(name)}`, null, { fold: false });
    if (result.error) throw new Error(result.error.message);
    this.#catalogs.add(name);
  }

  /**
   * Replace `alias`.`relation` with the rows the host fetched.
   *
   * The rows go in through a file the host holds, not through SQL text: values
   * that came from another database must not become statements here.
   */
  async load(alias: string, relation: RelationRows): Promise<void> {
    const name = aliasFor(alias);
    if (!isLinkName(relation.name)) {
      throw new Error(`duckdb: ${JSON.stringify(relation.name)} is not a relation name`);
    }
    await this.catalog(name);
    // The table is declared from the peer's columns, then filled. Creating it
    // with `AS SELECT` instead would make the CSV reader's dialect sniffer part
    // of the contract — and a relation with no rows has nothing to sniff, so an
    // empty peer would fail to load at all.
    const definition = [
      ...relation.columns.map((column) => `${quoteIdent(column.name)} ${duckdbTypeOf(column.type)}`),
      // The peer's key travels with the relation, so `ON CONFLICT (email)` in a
      // write-back resolves the way it would on the owner. Without it the loaded
      // table is a pile of rows and an upsert has nothing to conflict on.
      // A key the peer assigns is absent from a row that has just been created,
      // so the loaded table must allow it to be null — and a table without a
      // primary key is also a table an upsert cannot target, which is right:
      // nobody upserts a node by an id they do not have.
      ...(relation.key.length > 0 && relation.generated !== true
        ? [`PRIMARY KEY (${relation.key.map((name) => quoteIdent(name)).join(", ")})`]
        : []),
    ].join(", ");
    const created = await this.#run(
      `CREATE OR REPLACE TABLE ${quoteIdent(name)}.${quoteIdent(relation.name)} (${definition})`,
      null,
      { fold: false },
    );
    if (created.error) throw new Error(created.error.message);
    if (relation.rows.length === 0) return;

    const db = await this.#ensure();
    this.#scratch += 1;
    const path = `/federated/${name}.${this.#scratch}.csv`;
    db.register(path, encodeCsv(relation));
    try {
      const inserted = await this.#run(
        `INSERT INTO ${quoteIdent(name)}.${quoteIdent(relation.name)} ` +
          `SELECT * FROM read_csv('${path}', columns=${columnsLiteral(relation.columns)}, ` +
          `nullstr='\\N', header=false, delim=',', quote='"')`,
        null,
        { fold: false },
      );
      if (inserted.error) throw new Error(inserted.error.message);
    } finally {
      db.forget(path);
    }
  }

  /** Drop a federated catalog and everything loaded into it. */
  async unload(alias: string): Promise<void> {
    const name = aliasFor(alias);
    if (!this.#catalogs.has(name)) return;
    const result = await this.#run(`DETACH ${quoteIdent(name)}`, null, { fold: false });
    this.#catalogs.delete(name);
    if (result.error) throw new Error(result.error.message);
  }

  // --- schema --------------------------------------------------------------

  async schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>> {
    const tableNames = (await this.#rows(
      `SELECT table_name FROM duckdb_tables() WHERE database_name = current_database() ORDER BY table_name`,
    )).map((row) => String(row.table_name));

    const columns = await this.#rows(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM duckdb_columns() WHERE database_name = current_database()
       ORDER BY table_name, column_index`,
    );
    const indexes = await this.#rows(
      `SELECT index_name, table_name, is_unique, expressions
       FROM duckdb_indexes() WHERE database_name = current_database()`,
    );
    const constraints = await this.#rows(
      `SELECT table_name, constraint_type, constraint_text, constraint_column_names
       FROM duckdb_constraints() WHERE database_name = current_database()`,
    );

    const tables = tableNames.map((name) => ({
      name,
      columns: columns
        .filter((column) => String(column.table_name) === name)
        .map((column) => ({
          name: String(column.column_name),
          type: column.data_type === null ? null : String(column.data_type),
          not_null: column.is_nullable !== null && column.is_nullable !== undefined
            ? !Boolean(column.is_nullable)
            : false,
          default: column.column_default === undefined ? null : column.column_default,
        })),
      indexes: indexes
        .filter((index) => String(index.table_name) === name)
        .map((index) => ({
          name: String(index.index_name),
          unique: Boolean(index.is_unique),
          expressions: String(index.expressions ?? ""),
        })),
      constraints: constraints
        .filter((constraint) => String(constraint.table_name) === name)
        .map((constraint) => ({
          type: String(constraint.constraint_type),
          definition: String(constraint.constraint_text ?? ""),
          columns: Array.isArray(constraint.constraint_column_names)
            ? (constraint.constraint_column_names as unknown[]).map(String)
            : [],
        })),
    }));

    const version = await contentHash({ tables });
    const document: SourceDocumentBase & Record<string, unknown> = {
      shape: "relational",
      version,
      engine: { name: "duckdb", version: this.#db?.version ?? this.descriptor.version },
      graph: options.graph,
      generated_at: Date.now(),
      attached: this.attached(),
      tables,
    };
    if (options.counts) {
      const counts: Record<string, number> = {};
      for (const table of tables) {
        const row = (await this.#rows(`SELECT COUNT(*) AS n FROM ${quoteIdent(table.name)}`))[0];
        counts[table.name] = Number(row?.n ?? 0);
      }
      document.counts = counts;
    }
    return document;
  }

  // --- peers ---------------------------------------------------------------

  /**
   * Attach another database as a live catalog over quack.
   *
   * This is not a mount and not a federated catalog. A mount copies bytes in and
   * sends changed bytes back; a federated catalog holds rows this object was
   * handed and cannot be written. A peer is the other object's own catalog, with
   * its own transaction manager, so a write here happens there — during the
   * statement, inside the same transaction.
   */
  async peerAttach(alias: string, url: string, token: string, headers: Record<string, string> = {}): Promise<void> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`duckdb: ${alias} is not a usable alias`);
    if (this.#peers.has(alias)) throw new Error(`duckdb: ${alias} is already a peer`);
    const db = await this.#ensure();
    // The token travels in the protocol; quack reads it from a secret, not the URL.
    // Extra headers go the same way, which is how a shared host addresses one
    // object: quack always posts to `/quack` and carries nothing else.
    const extra = Object.entries(headers)
      .map(([name, value]) => `'${name.replaceAll("'", "''")}': '${value.replaceAll("'", "''")}'`)
      .join(", ");
    const options = [`TOKEN '${token.replaceAll("'", "''")}'`];
    if (extra) options.push(`EXTRA_HTTP_HEADERS MAP {${extra}}`);
    db.query(`CREATE SECRET ${quoteIdent(`durelate_${alias}`)} (TYPE quack, ${options.join(", ")})`);
    try {
      await db.queryAsync(`ATTACH '${url}' AS ${quoteIdent(alias)}`);
    } catch (error) {
      this.#peers.delete(alias);
      throw error;
    }
    this.#peers.set(alias, { token });
  }

  /**
   * Give this database a credential for a graph it can run Cypher against.
   *
   * The graph is addressed by URL in the statement, so the secret is scoped to
   * that URL and `cypher()` finds it by address. Nothing is attached and nothing
   * is copied: the statement runs on the graph, in the graph's own object.
   */
  async peerCypher(alias: string, url: string, token: string): Promise<void> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`duckdb: ${alias} is not a usable alias`);
    if (this.#peers.has(alias) || this.#cyphers.has(alias)) {
      throw new Error(`duckdb: ${alias} is already a peer`);
    }
    if (!/^https?:\/\//.test(url)) throw new Error(`duckdb: ${url} is not a graph URL`);
    const db = await this.#ensure();
    // The token is the whole reason this is a call and not a SQL statement: a
    // credential written into the SQL would be in the audit ring and in every
    // log the statement passes through.
    db.query(
      `CREATE SECRET ${quoteIdent(`durelate_${alias}`)} (TYPE relate, ` +
        `TOKEN '${token.replaceAll("'", "''")}', SCOPE '${url.replaceAll("'", "''")}')`,
    );
    this.#cyphers.set(alias, { url });
  }

  /** Drop a peer. Nothing is written back: the peer already has the writes. */
  async peerDetach(alias: string): Promise<void> {
    if (this.#peers.delete(alias)) {
      const db = await this.#ensure();
      await db.queryAsync(`DETACH ${quoteIdent(alias)}`);
      return;
    }
    if (this.#cyphers.delete(alias)) {
      const db = await this.#ensure();
      db.query(`DROP SECRET ${quoteIdent(`durelate_${alias}`)}`);
    }
  }

  /** The peers this object is attached to, and how. */
  peers(): { alias: string; kind: "quack" | "cypher"; url?: string }[] {
    return [
      ...[...this.#peers.keys()].map((alias) => ({ alias, kind: "quack" as const })),
      ...[...this.#cyphers.entries()].map(([alias, peer]) => ({ alias, kind: "cypher" as const, url: peer.url })),
    ];
  }

  /**
   * Answer one quack protocol request.
   *
   * The bytes are the extension's; nothing here parses them. The server validates
   * the client's token itself, so a caller that arrives with the wrong one is
   * turned away inside the protocol rather than by the host.
   */
  async quackHandle(request: Uint8Array, peer: string, token: string): Promise<Uint8Array> {
    const db = await this.#ensure();
    return db.quackHandle(request, peer, token);
  }

  async close(): Promise<void> {
    this.#txs.clear();
    this.#attached.clear();
    this.#catalogs.clear();
    this.#peers.clear();
    this.#db?.close();
    this.#db = undefined;
  }
}

const empty = (): EngineResult => ({ columns: [], rows: [], stats: {}, error: null });

const refused = (statement: string): EngineResult => ({
  ...empty(),
  error: {
    code: "DuckDB.Permission.ReadOnly",
    message: `this credential is read-only; the statement writes: ${statement.slice(0, 64)}`,
  },
});

const contentHash = async (value: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
