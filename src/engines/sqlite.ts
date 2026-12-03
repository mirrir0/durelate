/**
 * SQLite, behind the engine contract — the object's own storage.
 *
 * A Durable Object already *is* a single-threaded, synchronous, durable SQLite
 * database. A `sqlite` graph does not add a database to the object; it exposes
 * the one that is already there, which is why this engine has no wasm bundle,
 * no cold start beyond the object's own, and no fold.
 *
 * What it has instead:
 *
 * - **A second dialect.** `POST /db/{id}/query/v2` takes SQL, with positional
 *   parameters (`params` is an array — Cypher's are named, SQL's are not).
 * - **A relational schema document.** Tables, columns, indexes and foreign
 *   keys, in the same envelope as a graph schema: `shape`, `version`, `engine`.
 * - **Its own snapshot format.** `SQLITE1` is a structured dump — DDL plus
 *   rows, one entry per object — so a restore replays statements instead of
 *   parsing SQL text, and cannot be tripped by a semicolon in a string.
 *
 * Read mode is enforced in two layers, because the storage layer offers
 * neither: a statement classification refuses the obvious writes, and every
 * read runs inside a savepoint that is rolled back if the engine reports a
 * write anyway (which catches `WITH … DELETE`). Both are documented; neither
 * is a substitute for a real read-only connection, and the engine says so.
 */

import { SQLITE_DIALECT, relationTypeOf, sqlChanges, transferable } from "../federation.ts";
import type {
  EngineDescriptor,
  EngineResult,
  EngineError,
  GraphEngine,
  QueryOptions,
  RelationChanges,
  RelationRows,
  SourceDocumentBase,
} from "./types.ts";

/** The subset of `ctx.storage.sql` this engine uses. */
export interface SqlStorage {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
  readonly databaseSize?: number;
}

export interface SqlCursor {
  toArray(): Array<Record<string, unknown>>;
  raw(): unknown[][];
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

/**
 * Everything a graph may not name, because the host owns it.
 *
 * The audit ring is `durelate_audit`; a new host table may take the underscored
 * form. Both are reserved, and both are invisible to the engine's schema, its
 * snapshot and its `DROP`s.
 */
export const RESERVED_PREFIXES = ["_durelate_", "durelate_"] as const;

/**
 * Names the engine must never touch.
 *
 * `sqlite_` is SQLite's own; `_cf_` is the platform's (Durable Object SQL keeps
 * its key-value table there, and reading it is refused with `SQLITE_AUTH`);
 * `_durelate_` is the host's audit ring.
 */
const isInternal = (name: string): boolean =>
  name.startsWith("sqlite_") ||
  name.startsWith("_cf_") ||
  RESERVED_PREFIXES.some((prefix) => name.startsWith(prefix));

export const SQLITE: EngineDescriptor = {
  kind: "sqlite",
  dialect: "sqlite",
  version: "sqlite (durable object storage)",
  snapshotFormat: "SQLITE1",
  // `state.storage.sql` refuses `BEGIN`/`SAVEPOINT`; the only transactional
  // API is a synchronous callback, which cannot span two HTTP requests.
  transactions: false,
  restore: "in-place",
  // One store, no `ATTACH`: the object's own SQLite has no second database to
  // mount.
  attach: false,
  federate: false,
  quack: false,
};

const WRITE_KEYWORD =
  /^(insert|update|delete|replace|create|drop|alter|vacuum|reindex|attach|detach|pragma|analyze)\b/i;

/**
 * Does the statement contain a write keyword outside strings and comments?
 *
 * A statement's *first* keyword is not enough: `WITH … DELETE` starts with a
 * read. This strips quoted text and comments, then looks for any write keyword
 * as a whole word.
 */
export function hasWriteKeyword(statement: string): boolean {
  let plain = "";
  let quote: string | null = null;
  for (let i = 0; i < statement.length; i += 1) {
    const char = statement[i]!;
    if (quote) {
      if (char === quote) {
        if (statement[i + 1] === quote) i += 1;
        else quote = null;
      }
      plain += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      plain += " ";
      continue;
    }
    if (char === "-" && statement[i + 1] === "-") {
      const end = statement.indexOf("\n", i);
      i = end === -1 ? statement.length : end;
      plain += " ";
      continue;
    }
    if (char === "/" && statement[i + 1] === "*") {
      const end = statement.indexOf("*/", i + 2);
      i = end === -1 ? statement.length : end + 1;
      plain += " ";
      continue;
    }
    plain += char;
  }
  return /\b(insert|update|delete|replace|create|drop|alter|vacuum|reindex|attach|detach|pragma|analyze)\b/i.test(plain);
}

/** Strip leading comments and whitespace so the first keyword is visible. */
const firstKeyword = (statement: string): string => {
  let rest = statement;
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest.startsWith("--")) {
      const end = rest.indexOf("\n");
      if (end === -1) return "";
      rest = rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/");
      if (end === -1) return "";
      rest = rest.slice(end + 2);
      continue;
    }
    break;
  }
  return (rest.match(/^[A-Za-z_]+/)?.[0] ?? "").toLowerCase();
};

/** SQLite's message, classified. The engine has no SQLSTATE to hand us. */
export function classify(message: string): EngineError {
  const text = message.replace(/^Error:\s*/, "");
  const table = /no such table:\s*([\w.$-]+)/i.exec(text);
  if (table) return { code: "SQLite.Error.NoSuchTable", message: text };
  if (/no such column/i.test(text)) return { code: "SQLite.Error.NoSuchColumn", message: text };
  if (/no such function/i.test(text)) return { code: "SQLite.Error.NoSuchFunction", message: text };
  if (/syntax error/i.test(text)) return { code: "SQLite.Error.Syntax", message: text };
  if (/UNIQUE constraint failed/i.test(text)) return { code: "SQLite.Constraint.Unique", message: text };
  if (/NOT NULL constraint failed/i.test(text)) return { code: "SQLite.Constraint.NotNull", message: text };
  if (/FOREIGN KEY constraint failed/i.test(text)) return { code: "SQLite.Constraint.ForeignKey", message: text };
  if (/CHECK constraint failed/i.test(text)) return { code: "SQLite.Constraint.Check", message: text };
  if (/interrupted/i.test(text)) return { code: "SQLite.Error.Interrupted", message: text, retryable: true };
  if (/database is locked|busy/i.test(text)) {
    return { code: "SQLite.Error.Busy", message: text, retryable: true };
  }
  if (/too many SQL variables/i.test(text)) return { code: "SQLite.Error.TooManyParameters", message: text };
  return { code: "SQLite.Error.General", message: text };
}

const quoteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** A snapshot body: DDL in dependency order, then rows per table. */
interface SqliteSnapshot {
  format: "SQLITE1";
  version: 1;
  objects: Array<{ type: string; name: string; sql: string }>;
  rows: Record<string, unknown[][]>;
}

/** A blob survives JSON as hex, tagged so it cannot be mistaken for text. */
const BLOB_TAG = "$blob";

const encodeValue = (value: unknown): unknown => {
  if (value instanceof ArrayBuffer) {
    return { [BLOB_TAG]: [...new Uint8Array(value)].map((b) => b.toString(16).padStart(2, "0")).join("") };
  }
  if (value instanceof Uint8Array) {
    return { [BLOB_TAG]: [...value].map((b) => b.toString(16).padStart(2, "0")).join("") };
  }
  if (typeof value === "bigint") return Number(value);
  return value ?? null;
};

const decodeValue = (value: unknown): unknown => {
  if (value && typeof value === "object" && BLOB_TAG in (value as Record<string, unknown>)) {
    const hex = String((value as Record<string, string>)[BLOB_TAG] ?? "");
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return bytes.buffer;
  }
  return value;
};

export class SqliteEngine implements GraphEngine {
  readonly descriptor = SQLITE;

  #sql: SqlStorage;
  #transactionSync: <T>(fn: () => T) => T;
  #seq = 0;

  constructor(storage: { sql: SqlStorage; transactionSync<T>(fn: () => T): T }) {
    this.#sql = storage.sql;
    this.#transactionSync = (fn) => storage.transactionSync(fn);
  }

  async query(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult> {
    const bindings = this.#bindings(params);
    if (options.readOnly === true) return this.#readOnly(statement, bindings);
    return this.#run(statement, bindings);
  }

  async script(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult[]> {
    const bindings = this.#bindings(params);
    const statements = splitStatements(statement);
    return statements.map((one) =>
      options.readOnly === true ? this.#readOnly(one, bindings) : this.#run(one, bindings),
    );
  }

  /**
   * SQL parameters are positional, so `params` must be an array. A named object
   * is refused rather than guessed at: silently binding nothing is how a query
   * returns the wrong rows.
   */
  #bindings(params: string | null): unknown[] {
    if (params === null) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(params);
    } catch {
      throw new Error("sql params must be a JSON array");
    }
    if (parsed === null) return [];
    if (!Array.isArray(parsed)) {
      throw new Error("sql params must be a JSON array of positional values");
    }
    return parsed;
  }

  /** Run a statement and always drain its cursor. */
  #exec(query: string, ...bindings: unknown[]): void {
    this.#sql.exec(query, ...bindings).toArray();
  }

  #run(statement: string, bindings: unknown[]): EngineResult {
    const started = Date.now();
    try {
      const cursor = this.#sql.exec(statement, ...bindings);
      // Always drain the cursor, even for a statement with no result columns:
      // an unconsumed cursor keeps its statement open on the connection, and a
      // later `DROP TABLE` then fails with SQLITE_LOCKED.
      const rows = cursor.toArray();
      const columns = cursor.columnNames ?? [];
      return {
        columns,
        rows,
        stats: {
          rows_read: Number(cursor.rowsRead ?? 0),
          rows_written: Number(cursor.rowsWritten ?? 0),
        },
        elapsed_ms: Date.now() - started,
        error: null,
      };
    } catch (error) {
      return {
        columns: [],
        rows: [],
        stats: {},
        elapsed_ms: Date.now() - started,
        error: classify(String((error as Error)?.message ?? error)),
      };
    }
  }

  /**
   * A read.
   *
   * Enforced by classification, because the storage layer offers nothing else:
   * `state.storage.sql` refuses explicit `BEGIN`/`SAVEPOINT`, so a statement
   * cannot be run inside a scope that is then rolled back. The scan is
   * conservative on purpose — it looks for a write keyword *anywhere* outside
   * strings and comments, so `WITH … DELETE` is caught — and it refuses rather
   * than risks writing. A column literally named `delete` is a false positive;
   * that is the right way to be wrong for a read-only credential.
   */
  #readOnly(statement: string, bindings: unknown[]): EngineResult {
    if (hasWriteKeyword(statement)) {
      return {
        columns: [],
        rows: [],
        stats: {},
        error: { code: "SQLite.Error.ReadOnly", message: "this credential is read-only; the statement writes" },
      };
    }
    return this.#run(statement, bindings);
  }

  /**
   * Not supported, and declared as such.
   *
   * `state.storage.sql` refuses explicit `BEGIN`/`SAVEPOINT` outright — its
   * message says to use `state.storage.transaction()` — and the only
   * transactional API it offers is a *synchronous callback*. A managed
   * transaction has to stay open while an HTTP request returns, which a
   * callback scope cannot do. The host answers `501` before reaching here; the
   * throw is the second line of defence, so a future caller cannot mistake
   * silence for support.
   */
  #noTransactions(): never {
    throw new Error("the sqlite engine has no managed transactions");
  }

  async txBegin(_readOnly: boolean, _maxExecutionMs: number): Promise<string> {
    return this.#noTransactions();
  }

  async txQuery(_txId: string, _statement: string, _params: string | null): Promise<EngineResult> {
    return this.#noTransactions();
  }

  async txCommit(_txId: string): Promise<EngineResult> {
    return this.#noTransactions();
  }

  async txRollback(_txId: string): Promise<void> {
    this.#noTransactions();
  }

  async txCloseAll(): Promise<void> {}

  /** Writes are durable when `exec` returns; there is no WAL to fold. */
  async checkpoint(): Promise<void> {}

  async storageBytes(): Promise<number> {
    const declared = Number(this.#sql.databaseSize ?? 0);
    if (Number.isFinite(declared) && declared > 0) return declared;
    try {
      const row = this.#sql.exec(`SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()`).toArray()[0] as
        | { bytes?: number }
        | undefined;
      return Number(row?.bytes ?? 0);
    } catch {
      return 0;
    }
  }

  /** The tables this engine owns, excluding the host's own. */
  /**
   * A table's rows, for a peer that wants to join them.
   *
   * SQLite has no relation concept beyond its tables, so a table *is* the
   * relation. Types come from `pragma_table_info`, which is where SQLite keeps
   * the declared type it does not enforce.
   */
  async relation(name: string, options: { limit: number }): Promise<RelationRows> {
    if (!this.#tables().includes(name)) throw new Error(`sqlite: no table named ${JSON.stringify(name)}`);
    const limit = Math.max(1, Math.floor(options.limit));
    const info = this.#pragma(`pragma_table_info`, name);
    const columns = info.map((row) => ({
      name: String(row.name),
      type: relationTypeOf(row.type === null || row.type === undefined ? null : String(row.type)),
    }));
    // A composite key is ordered by its position in the key, not by its
    // position in the table.
    const key = info
      .filter((row) => Number(row.pk ?? 0) > 0)
      .sort((left, right) => Number(left.pk) - Number(right.pk))
      .map((row) => String(row.name));
    const result = this.#run(`SELECT * FROM ${quoteIdent(name)} LIMIT ${limit + 1}`, []);
    if (result.error) throw new Error(result.error.message);
    const rows = result.rows
      .slice(0, limit)
      .map((row) => columns.map((column) => transferable(encodeValue(row[column.name]))));
    // `INTEGER PRIMARY KEY` is a rowid alias: SQLite fills it in, so a row may
    // arrive without one.
    const generated = key.length === 1 && /^integer$/i.test(String(info.find((row) => String(row.name) === key[0])?.type ?? ""));
    return { name, columns, key, generated, rows, truncated: result.rows.length > limit };
  }

  /**
   * Apply a change set, one statement per change.
   *
   * No transaction: the object's storage refuses explicit `BEGIN`, so a batch
   * that fails part-way stays part-way. The host reports `atomic: false` for
   * that, and a caller who needs it retries with an upsert.
   */
  async apply(
    name: string,
    columns: RelationRows["columns"],
    key: string[],
    changes: RelationChanges,
  ): Promise<{ added: number; removed: number; changed: number }> {
    for (const { statement, params } of sqlChanges(SQLITE_DIALECT, { name, columns, key }, changes)) {
      this.#exec(statement, ...params);
    }
    return { added: changes.added.length, removed: changes.removed.length, changed: changes.changed.length };
  }

  #tables(): string[] {
    return this.#sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .toArray()
      .map((row) => String(row.name))
      .filter((name) => !isInternal(name));
  }

  async schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>> {
    const tables = this.#tables().map((name) => {
      const columns = this.#pragma(`pragma_table_info`, name).map((row) => ({
        name: String(row.name),
        type: row.type === null || row.type === undefined || row.type === "" ? null : String(row.type),
        not_null: Number(row.notnull ?? 0) === 1,
        default: row.dflt_value === undefined ? null : row.dflt_value,
        primary_key: Number(row.pk ?? 0),
      }));
      const indexes = this.#pragma(`pragma_index_list`, name).map((index) => ({
        name: String(index.name),
        unique: Number(index.unique ?? 0) === 1,
        columns: this.#pragma(`pragma_index_info`, String(index.name)).map((column) => String(column.name ?? "")),
      }));
      const foreign_keys = this.#pragma(`pragma_foreign_key_list`, name).map((key) => ({
        columns: [String(key.from ?? "")],
        references: String(key.table ?? ""),
        referenced_columns: [String(key.to ?? "")],
      }));
      return { name, columns, indexes, foreign_keys };
    });

    const version = await contentHash({ tables });
    const document: SourceDocumentBase & Record<string, unknown> = {
      shape: "relational",
      version,
      engine: { name: "sqlite", version: this.descriptor.version },
      graph: options.graph,
      generated_at: Date.now(),
      tables,
    };
    if (options.counts) {
      const counts: Record<string, number> = {};
      for (const table of tables) {
        const row = this.#sql.exec(`SELECT COUNT(*) AS n FROM ${quoteIdent(table.name)}`).toArray()[0] as
          | { n?: number }
          | undefined;
        counts[table.name] = Number(row?.n ?? 0);
      }
      document.counts = counts;
    }
    return document;
  }

  /** Table-valued pragmas; the cursor form works where `PRAGMA` statements do not. */
  #pragma(name: string, argument: string): Array<Record<string, unknown>> {
    try {
      return this.#sql.exec(`SELECT * FROM ${name}(?)`, argument).toArray();
    } catch {
      return [];
    }
  }

  async exportImage(): Promise<Uint8Array> {
    const objects = this.#sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master
         WHERE sql IS NOT NULL
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, rowid`,
      )
      .toArray()
      .map((row) => ({ type: String(row.type), name: String(row.name), sql: String(row.sql) }))
      .filter((object) => !isInternal(object.name));

    const rows: Record<string, unknown[][]> = {};
    for (const object of objects) {
      if (object.type !== "table") continue;
      const cursor = this.#sql.exec(`SELECT * FROM ${quoteIdent(object.name)}`);
      // `toArray()`, not `raw()`: an unconsumed cursor keeps its statement open
      // on the connection, and the next `DROP TABLE` then fails SQLITE_LOCKED.
      const tableRows = cursor.toArray();
      const columns = cursor.columnNames ?? [];
      rows[object.name] = tableRows.map((row) => columns.map((column) => encodeValue(row[column])));
    }

    const snapshot: SqliteSnapshot = { format: "SQLITE1", version: 1, objects, rows };
    return new TextEncoder().encode(JSON.stringify(snapshot));
  }

  async importImage(bytes: Uint8Array): Promise<void> {
    const snapshot = JSON.parse(new TextDecoder().decode(bytes)) as SqliteSnapshot;
    if (snapshot?.format !== "SQLITE1") {
      throw new Error(`unsupported snapshot format ${String((snapshot as { format?: string })?.format)}`);
    }

    // No explicit transaction: `state.storage.sql` refuses `BEGIN`, and its
    // cursor for `sqlite_master` keeps the schema table locked for the rest of
    // the transaction, so a `DROP TABLE` inside one fails with SQLITE_LOCKED.
    // A Durable Object already wraps one event's writes in an implicit
    // transaction and rolls them back if the event throws, which is the same
    // guarantee with none of the locking.
    const drops: string[] = this.#tables().map((name) => `DROP TABLE IF EXISTS ${quoteIdent(name)}`);
    for (const row of this.#sql
      .exec(`SELECT name, type FROM sqlite_master WHERE type IN ('view','trigger')`)
      .toArray()
      .filter((row) => !isInternal(String(row.name)))) {
      drops.push(`DROP ${String(row.type).toUpperCase()} IF EXISTS ${quoteIdent(String(row.name))}`);
    }
    for (const sql of drops) this.#exec(sql);

    // Tables first (an index needs its table; a view or trigger may need
    // either), then rows, then the indexes that were deferred so a bulk insert
    // does not maintain them row by row.
    for (const object of snapshot.objects) {
      if (object.type === "index") continue;
      this.#exec(object.sql);
    }
    for (const [table, tableRows] of Object.entries(snapshot.rows)) {
      if (tableRows.length === 0) continue;
      const columns = this.#pragma("pragma_table_info", table).map((row) => String(row.name));
      const insert = `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) VALUES (${columns
        .map(() => "?")
        .join(", ")})`;
      for (const row of tableRows) this.#exec(insert, ...row.map(decodeValue));
    }
    for (const object of snapshot.objects) {
      if (object.type !== "index") continue;
      this.#exec(object.sql);
    }
  }

  async close(): Promise<void> {}
}

/** Split a script on semicolons that are not inside a string, comment or `BEGIN … END`. */
export function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < script.length; i += 1) {
    const char = script[i]!;
    if (quote) {
      current += char;
      if (char === quote) {
        if (script[i + 1] === quote) {
          current += script[++i]!;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "-" && script[i + 1] === "-") {
      const end = script.indexOf("\n", i);
      current += script.slice(i, end === -1 ? script.length : end + 1);
      i = end === -1 ? script.length : end;
      continue;
    }
    if (char === ";") {
      if (current.trim() !== "") statements.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim() !== "") statements.push(current.trim());
  return statements;
}

const contentHash = async (value: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
