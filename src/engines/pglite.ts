/**
 * PostgreSQL, behind the engine contract.
 *
 * This is PGlite — PostgreSQL 18 compiled to wasm — running inside the Durable
 * Object, with its filesystem in the object's SQLite. It is the third engine and
 * the first one that needed the host to change rather than the engine: PGlite
 * suspends mid-statement while its filesystem promises resolve, which is why
 * {@link GraphEngine} is asynchronous.
 *
 * Three things make it possible, and none of them is storage:
 *
 * 1. **Emscripten's runtime code generation is precompiled.** Workers forbid
 *    `new WebAssembly.Module`, and Emscripten's `addFunction` uses exactly that
 *    to wrap a JS callback as a wasm table entry. Only *compilation* is
 *    forbidden, so the two tiny trampoline modules are built at build time
 *    (`scripts/pglite-callbacks.mjs`) and instantiated per callback.
 * 2. **`initdb` runs at build time.** It execs `postgres -V` to check versions,
 *    and a Worker has no processes. `scripts/pglite-seed.mjs` initialises a
 *    blank cluster in Node and ships it; the runtime loads it with
 *    `loadDataDir`.
 * 3. **The engine is built for a smaller heap.** Stock PGlite imports a memory
 *    of at least 128 MiB; a Durable Object has 128 MB for everything. The
 *    vendored build asks for 64 MiB — see `src/pglite-wasm/manifest.json` for
 *    the source commits and the checksum.
 */

// Side effect first: it removes the Node tell before PGlite's glue is evaluated.
// The order of these two imports is the fix, not an accident.
import "./pglite-node-hide.ts";
import { PGlite } from "@electric-sql/pglite";
import pgliteWasm from "../pglite-wasm/pglite.wasm";
import initdbWasm from "../pglite-wasm/initdb.wasm";
import fsBundleData from "../pglite-wasm/pglite.data";
import seedData from "../pglite-wasm/seed.data";
import callback1 from "../pglite-wasm/callback-1.wasm";
import callback2 from "../pglite-wasm/callback-2.wasm";
import { POSTGRES_DIALECT, relationTypeOf, sqlChanges, transferable } from "../federation.ts";
import { SqliteFilesystem, type PgliteStorage } from "./pglite-fs.ts";
import { gunzip, gzip, restoreCluster, restoreFromStream, serializeCluster } from "./pglite-image.ts";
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

/** A quoted identifier, which `to_regclass` hands back unquoted. */
const quoteIdent = (name: string): string =>
  name
    .split(".")
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join(".");

export const PGLITE: EngineDescriptor = {
  kind: "pglite",
  dialect: "postgres",
  version: "postgres 18.3 (pglite 0.5.8)",
  snapshotFormat: "PGDATA1",
  // Postgres has real transactions, and PGlite's session stays open between
  // requests, so `BEGIN` … `COMMIT` across two HTTP calls works.
  transactions: true,
  restore: "restart",
  // Postgres could, with `ATTACH`-equivalent FDWs, but this build ships none.
  attach: false,
  federate: false,
  quack: false,
};

/** The trampolines `scripts/pglite-callbacks.mjs` precompiles. */
const ADAPTERS: Record<string, WebAssembly.Module> = {
  pi: callback1 as WebAssembly.Module,
  ppp: callback2 as WebAssembly.Module,
  iii: callback2 as WebAssembly.Module,
};

/**
 * Replace Emscripten's runtime-compiling `addFunction` with one that
 * instantiates a precompiled trampoline. Called from `preRun`, before the
 * runtime initialises.
 */
export function installCallbacks(mod: { addFunction: (fn: unknown, sig: string) => number }): void {
  const add = mod.addFunction.bind(mod);
  mod.addFunction = (fn: unknown, sig: string) => {
    const module = ADAPTERS[sig];
    if (!module) {
      throw new Error(
        `pglite: no precompiled callback trampoline for signature '${sig}'; ` +
          `add it to scripts/pglite-callbacks.mjs`,
      );
    }
    const instance = new WebAssembly.Instance(module, { e: { f: fn as WebAssembly.ImportValue } });
    return add(instance.exports.f, sig);
  };
}

/** PostgreSQL's error object, as the wire's. */
function classify(error: unknown): EngineError {
  const pg = error as { message?: string; code?: string; detail?: string; hint?: string };
  const message = pg?.message ?? String(error);
  const code = pg?.code;
  return {
    code: code ? `Postgres.Error.${code}` : "Postgres.Error.General",
    message,
  };
}

export class PgliteEngine implements GraphEngine {
  readonly descriptor = PGLITE;

  #pg: PGlite;
  #fs: SqliteFilesystem;
  #storage: PgliteStorage;
  #transactions = new Set<string>();
  #seq = 0;

  private constructor(pg: PGlite, fs: SqliteFilesystem, storage: PgliteStorage) {
    this.#pg = pg;
    this.#fs = fs;
    this.#storage = storage;
  }

  static async open(storage: PgliteStorage, _id: string): Promise<PgliteEngine> {
    const fs = new SqliteFilesystem(storage, installCallbacks as (mod: unknown) => void);

    // The cluster is written into the filesystem *before* Postgres starts, one
    // chunk at a time: a staged restore, or the blank cluster on first open.
    // `loadDataDir` is deliberately not used — it inflates the whole tarball in
    // memory, which the object does not have.
    // Both are gzipped images. Restoring happens before Postgres starts, so the
    // inflation peak (~40 MB) is paid while the wasm module is not yet holding
    // its 64 MiB.
    // Both are gzipped images, streamed in one chunk at a time. Restoring
    // happens before Postgres starts, so the inflation cost is paid while the
    // wasm module is not yet holding its 64 MiB.
    const pending = fs.pending();
    if (pending) {
      await restoreCluster(fs, await gunzip(pending));
      fs.unstage();
    } else if (!fs.hasCluster()) {
      await restoreFromStream(fs, await gunzipStream(new Uint8Array(seedData as ArrayBuffer)));
    }

    const pg = await PGlite.create({
      pgliteWasmModule: pgliteWasm as WebAssembly.Module,
      initdbWasmModule: initdbWasm as WebAssembly.Module,
      fsBundle: new Blob([fsBundleData as ArrayBuffer]),
      fs: fs as never,
      // 64 MiB, because the object's ceiling is 128 MB and the module's own
      // import asks for at least this much.
      initialMemory: 64 * 1024 * 1024,
      relaxedDurability: false,
      startParams: [...PGlite.defaultStartParams, "-c", "shared_buffers=8MB"],
    });

    if (pending) fs.unstage();
    return new PgliteEngine(pg, fs, storage);
  }

  /** PGlite's parameters are positional, like every Postgres client's. */
  #params(params: string | null): unknown[] | undefined {
    if (params === null) return undefined;
    const parsed = JSON.parse(params) as unknown;
    if (parsed === null) return undefined;
    if (!Array.isArray(parsed)) {
      throw new Error("postgres params must be a JSON array of positional values");
    }
    return parsed;
  }

  async #run(statement: string, params: string | null): Promise<EngineResult> {
    const started = Date.now();
    try {
      const result = await this.#pg.query(statement, this.#params(params) as never);
      const fields = (result.fields ?? []).map((field) => field.name);
      return {
        columns: fields,
        rows: (result.rows ?? []) as Array<Record<string, unknown>>,
        stats: {
          rows_read: (result.rows ?? []).length,
          ...(typeof result.affectedRows === "number" ? { rows_written: result.affectedRows } : {}),
        },
        elapsed_ms: Date.now() - started,
        error: null,
      };
    } catch (error) {
      return { columns: [], rows: [], stats: {}, elapsed_ms: Date.now() - started, error: classify(error) };
    }
  }

  async query(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult> {
    if (options.readOnly === true) {
      // Postgres enforces this itself: a read-only transaction refuses writes
      // with SQLSTATE 25006, which is the honest answer rather than a guess.
      return await this.#readOnlyQuery(statement, params);
    }
    return await this.#run(statement, params);
  }

  async #readOnlyQuery(statement: string, params: string | null): Promise<EngineResult> {
    try {
      await this.#pg.exec("BEGIN READ ONLY");
      const result = await this.#run(statement, params);
      await this.#pg.exec("ROLLBACK");
      return result;
    } catch (error) {
      return { columns: [], rows: [], stats: {}, error: classify(error) };
    }
  }

  async script(statement: string, params: string | null, options: QueryOptions): Promise<EngineResult[]> {
    // A Postgres script is several statements in one session; `exec` returns no
    // rows, so each statement is run in turn to keep the envelope per statement.
    const statements = splitStatements(statement);
    const results: EngineResult[] = [];
    for (const one of statements) results.push(await this.query(one, params, options));
    return results;
  }

  async txBegin(readOnly: boolean, _maxExecutionMs: number): Promise<string> {
    const id = `pg_tx_${++this.#seq}`;
    await this.#pg.exec(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    this.#transactions.add(id);
    return id;
  }

  async txQuery(txId: string, statement: string, params: string | null): Promise<EngineResult> {
    if (!this.#transactions.has(txId)) {
      return {
        columns: [],
        rows: [],
        stats: {},
        error: { code: "Postgres.Error.25P01", message: `no open transaction ${txId}` },
      };
    }
    return await this.#run(statement, params);
  }

  async txCommit(txId: string): Promise<EngineResult> {
    const empty: EngineResult = { columns: [], rows: [], stats: {}, error: null };
    if (!this.#transactions.has(txId)) {
      return { ...empty, error: { code: "Postgres.Error.25P01", message: `no open transaction ${txId}` } };
    }
    this.#transactions.delete(txId);
    try {
      await this.#pg.exec("COMMIT");
      return empty;
    } catch (error) {
      return { ...empty, error: classify(error) };
    }
  }

  async txRollback(txId: string): Promise<void> {
    if (!this.#transactions.delete(txId)) return;
    try {
      await this.#pg.exec("ROLLBACK");
    } catch {
      // A session that already aborted has nothing to roll back.
    }
  }

  async txCloseAll(): Promise<void> {
    for (const id of [...this.#transactions]) await this.txRollback(id);
  }

  /** Postgres checkpoints on its own schedule; the filesystem is already durable. */
  async checkpoint(): Promise<void> {
    await this.#fs.syncToFs();
  }

  async storageBytes(): Promise<number> {
    return this.#fs.bytes();
  }

  /**
   * A table's rows, for a peer that wants to join them.
   *
   * Postgres has one more thing to get right than SQLite: a table can live in a
   * schema other than `public`, so the relation name is resolved the way a query
   * would resolve it — through `to_regclass` — and the columns come from the
   * catalog rather than from a guess.
   */
  async relation(name: string, options: { limit: number }): Promise<RelationRows> {
    const limit = Math.max(1, Math.floor(options.limit));
    const resolved = await this.#pg.query<{ name: string | null }>(`SELECT to_regclass($1)::text AS name`, [name]);
    const table = resolved.rows[0]?.name ?? null;
    if (!table) throw new Error(`postgres: no table named ${JSON.stringify(name)}`);
    const [schema, tableName] = table.includes(".") ? table.split(".") : ["public", table];
    const columns = await this.#pg.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schema, tableName],
    );
    const result = await this.#run(`SELECT * FROM ${quoteIdent(table)} LIMIT ${limit + 1}`, null);
    if (result.error) throw new Error(result.error.message);
    const names = columns.rows.map((column) => column.column_name);
    const rows = result.rows.slice(0, limit).map((row) => names.map((column) => transferable(row[column])));
    const keys = await this.#pg.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
        WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = $1 AND tc.table_name = $2
        ORDER BY kcu.ordinal_position`,
      [schema, tableName],
    );
    return {
      name,
      columns: columns.rows.map((column) => ({ name: column.column_name, type: relationTypeOf(column.data_type) })),
      key: keys.rows.map((row) => row.column_name),
      rows,
      truncated: result.rows.length > limit,
    };
  }

  /** Apply a change set inside one transaction: Postgres can, so it does. */
  async apply(
    name: string,
    columns: RelationRows["columns"],
    key: string[],
    changes: RelationChanges,
  ): Promise<{ added: number; removed: number; changed: number }> {
    const plan = sqlChanges(POSTGRES_DIALECT, { name, columns, key }, changes);
    if (plan.length === 0) return { added: 0, removed: 0, changed: 0 };
    await this.#pg.exec("BEGIN");
    try {
      for (const { statement, params } of plan) await this.#pg.query(statement, params as never);
      await this.#pg.exec("COMMIT");
    } catch (error) {
      await this.#pg.exec("ROLLBACK");
      throw error;
    }
    return { added: changes.added.length, removed: changes.removed.length, changed: changes.changed.length };
  }

  async schema(options: { graph: string; counts: boolean }): Promise<SourceDocumentBase & Record<string, unknown>> {
    const columns = await this.#pg.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_schema = 'public'
        ORDER BY table_name, ordinal_position`,
    );

    const keys = await this.#pg.query<{ table_name: string; column_name: string }>(
      `SELECT tc.table_name, kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name
          AND kcu.table_schema = tc.table_schema
        WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'`,
    );
    const primary = new Set(keys.rows.map((row) => `${row.table_name}.${row.column_name}`));

    const indexes = await this.#pg.query<{ tablename: string; indexname: string; indexdef: string }>(
      `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
    );

    const tables = new Map<string, Array<Record<string, unknown>>>();
    for (const column of columns.rows) {
      const list = tables.get(column.table_name) ?? [];
      list.push({
        name: column.column_name,
        type: column.data_type,
        not_null: column.is_nullable === "NO",
        default: column.column_default,
        primary_key: primary.has(`${column.table_name}.${column.column_name}`),
      });
      tables.set(column.table_name, list);
    }

    const document: SourceDocumentBase & Record<string, unknown> = {
      shape: "relational",
      version: await contentHash({
        tables: [...tables.entries()].map(([name, columns]) => ({ name, columns })),
      }),
      engine: { name: "postgres", version: this.descriptor.version },
      graph: options.graph,
      generated_at: Date.now(),
      tables: [...tables.entries()].map(([name, columns]) => ({
        name,
        columns,
        indexes: indexes.rows
          .filter((index) => index.tablename === name)
          .map((index) => ({ name: index.indexname, definition: index.indexdef })),
      })),
    };

    if (options.counts) {
      const counts: Record<string, number> = {};
      for (const table of tables.keys()) {
        const row = await this.#pg.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM "${table}"`);
        counts[table] = Number(row.rows[0]?.n ?? 0);
      }
      document.counts = counts;
    }
    return document;
  }

  /**
   * The cluster as a filesystem image.
   *
   * Read from the filesystem, not through PGlite: `dumpDataDir` builds the
   * whole tarball in memory beside a running Postgres, and this object has room
   * for one of those, not both. Postgres is checkpointed first so the files on
   * disk are the committed state.
   */
  async exportImage(): Promise<Uint8Array> {
    await this.#pg.exec("CHECKPOINT");
    return await gzip(serializeCluster(this.#fs));
  }

  /**
   * Stage the data directory and drop the current one.
   *
   * `loadDataDir` is a create-time option, so the restore lands on the next
   * open — which the host triggers immediately after, because it closes the
   * engine before calling this.
   */
  async importImage(bytes: Uint8Array): Promise<void> {
    this.#fs.clear();
    this.#fs.stage(bytes);
  }

  async close(): Promise<void> {
    await this.txCloseAll();
    try {
      await this.#pg.close();
    } catch {
      // A session that already died has nothing to close.
    }
  }
}

/** Split a script on semicolons outside strings, comments and dollar quotes. */
export function splitStatements(script: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  let dollar: string | null = null;

  for (let i = 0; i < script.length; i += 1) {
    const char = script[i]!;
    if (dollar) {
      if (script.startsWith(dollar, i)) {
        current += dollar;
        i += dollar.length - 1;
        dollar = null;
        continue;
      }
      current += char;
      continue;
    }
    if (quote) {
      current += char;
      if (char === quote) {
        if (script[i + 1] === quote) current += script[++i]!;
        else quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "$") {
      const match = /^\$[A-Za-z_]*\$/.exec(script.slice(i));
      if (match) {
        dollar = match[0];
        current += dollar;
        i += dollar.length - 1;
        continue;
      }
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

/** A gzip stream over bytes already in memory (the seed, a staged restore). */
const gunzipStream = async (bytes: Uint8Array): Promise<ReadableStream<Uint8Array>> =>
  new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("gzip"));

const contentHash = async (value: unknown): Promise<string> => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
