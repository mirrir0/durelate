/**
 * A Durable Object storage backend behind the browser OPFS API.
 *
 * `@relate/relate-wasm` opens its durable store with
 * `RelateDb.open("opfs://<name>")`. That path only touches four async calls
 * (`navigator.storage.getDirectory`, `getDirectoryHandle`, `getFileHandle`,
 * `createSyncAccessHandle`) and six synchronous methods on the returned
 * handle (`getSize`, `truncate`, `flush`, `close`, `read`, `write`).
 *
 * Inside a Durable Object, `ctx.storage.sql.exec` is synchronous, so that
 * whole surface can be implemented over SQLite. Installing this shim lets
 * the stock WASM bundle open a durable store on Durable Object storage with
 * no fork of the engine and no Rust of our own — the catalog, slot pool,
 * freelist and VFS semantics all stay upstream.
 *
 * Files are chunked: a slot can grow past any single-value limit, and a
 * partial write only rewrites the chunks it touches.
 */

/** Bytes per stored chunk. Keep this a power of two. */
export const CHUNK_SIZE = 8192;

/** The subset of `SqlStorage` this shim uses. */
export interface SqlStorage {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] };
}

/** The subset of `DurableObjectStorage` this shim uses. */
export interface ShimStorage {
  sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`relate/opfs: unexpected chunk type ${typeof value}`);
};

const CHUNK_SQL = [
  `CREATE TABLE IF NOT EXISTS relate_files (
     id INTEGER PRIMARY KEY,
     path TEXT UNIQUE NOT NULL,
     len INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS relate_chunks (
     file INTEGER NOT NULL,
     seq INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (file, seq)
   ) WITHOUT ROWID`,
];

/** One open file: the SQLite-backed equivalent of a sync access handle. */
class ShimSyncAccessHandle {
  #storage: ShimStorage;
  #file: number;
  #closed = false;

  constructor(storage: ShimStorage, file: number) {
    this.#storage = storage;
    this.#file = file;
  }

  #assertOpen() {
    if (this.#closed) throw new Error("relate/opfs: access handle is closed");
  }

  #len(): number {
    const row = this.#storage.sql
      .exec(`SELECT len FROM relate_files WHERE id = ?`, this.#file)
      .toArray()[0] as { len: number } | undefined;
    return Number(row?.len ?? 0);
  }

  getSize(): number {
    this.#assertOpen();
    return this.#len();
  }

  read(buffer: Uint8Array, options?: { at?: number }): number {
    this.#assertOpen();
    const at = options?.at ?? 0;
    const total = this.#len();
    if (at >= total) return 0;
    const n = Math.min(buffer.length, total - at);
    let done = 0;
    while (done < n) {
      const pos = at + done;
      const seq = Math.floor(pos / CHUNK_SIZE);
      const off = pos % CHUNK_SIZE;
      const row = this.#storage.sql
        .exec(`SELECT data FROM relate_chunks WHERE file = ? AND seq = ?`, this.#file, seq)
        .toArray()[0] as { data: unknown } | undefined;
      if (!row) throw new Error(`relate/opfs: missing chunk ${seq}`);
      const chunk = asBytes(row.data);
      const take = Math.min(chunk.length - off, n - done);
      buffer.set(chunk.subarray(off, off + take), done);
      done += take;
    }
    return n;
  }

  write(buffer: Uint8Array, options?: { at?: number }): number {
    this.#assertOpen();
    const at = options?.at ?? 0;
    if (buffer.length === 0) return 0;
    this.#storage.transactionSync(() => {
      let done = 0;
      while (done < buffer.length) {
        const pos = at + done;
        const seq = Math.floor(pos / CHUNK_SIZE);
        const off = pos % CHUNK_SIZE;
        const take = Math.min(CHUNK_SIZE - off, buffer.length - done);
        const existing = this.#storage.sql
          .exec(`SELECT data FROM relate_chunks WHERE file = ? AND seq = ?`, this.#file, seq)
          .toArray()[0] as { data: unknown } | undefined;
        const base = existing ? asBytes(existing.data) : new Uint8Array(0);
        const out = new Uint8Array(Math.max(base.length, off + take));
        out.set(base, 0);
        out.set(buffer.subarray(done, done + take), off);
        this.#storage.sql.exec(
          `INSERT OR REPLACE INTO relate_chunks (file, seq, data) VALUES (?, ?, ?)`,
          this.#file,
          seq,
          out,
        );
        done += take;
      }
      const end = at + buffer.length;
      if (end > this.#len()) {
        this.#storage.sql.exec(`UPDATE relate_files SET len = ? WHERE id = ?`, end, this.#file);
      }
    });
    return buffer.length;
  }

  truncate(len: number): void {
    this.#assertOpen();
    this.#storage.transactionSync(() => {
      const keep = Math.ceil(len / CHUNK_SIZE);
      this.#storage.sql.exec(
        `DELETE FROM relate_chunks WHERE file = ? AND seq >= ?`,
        this.#file,
        keep,
      );
      this.#storage.sql.exec(`UPDATE relate_files SET len = ? WHERE id = ?`, len, this.#file);
    });
  }

  flush(): void {
    this.#assertOpen();
    // Every write is its own committed statement; nothing is buffered.
  }

  close(): void {
    this.#closed = true;
  }
}

/** A directory in the virtual tree; only its path prefix matters. */
class ShimDirectoryHandle {
  #storage: ShimStorage;
  #path: string;

  constructor(storage: ShimStorage, path: string) {
    this.#storage = storage;
    this.#path = path;
  }

  async getDirectoryHandle(name: string, _options?: { create?: boolean }) {
    return new ShimDirectoryHandle(this.#storage, this.#join(name));
  }

  async getFileHandle(name: string, _options?: { create?: boolean }) {
    const path = this.#join(name);
    const row = this.#storage.sql
      .exec(`SELECT id FROM relate_files WHERE path = ?`, path)
      .toArray()[0] as { id: number } | undefined;
    const id =
      row?.id ??
      (() => {
        this.#storage.sql.exec(`INSERT OR IGNORE INTO relate_files (path, len) VALUES (?, 0)`, path);
        const created = this.#storage.sql
          .exec(`SELECT id FROM relate_files WHERE path = ?`, path)
          .toArray()[0] as { id: number } | undefined;
        if (!created) throw new Error(`relate/opfs: could not create ${path}`);
        return created.id;
      })();
    return {
      createSyncAccessHandle: async () => new ShimSyncAccessHandle(this.#storage, id),
    };
  }

  #join(name: string) {
    return this.#path ? `${this.#path}/${name}` : name;
  }
}

/**
 * Make `RelateDb.open("opfs://…")` resolve against this Durable Object's
 * SQLite storage. Idempotent per storage handle.
 */
export function installDurableOpfs(storage: ShimStorage): void {
  for (const statement of CHUNK_SQL) storage.sql.exec(statement);

  const root = new ShimDirectoryHandle(storage, "");

  const scope = globalThis as unknown as Record<string, unknown>;

  // `opfs.js` refuses to run unless it believes it is in a dedicated worker.
  // `instanceof` consults `Symbol.hasInstance` on the right-hand side, so a
  // predicate is enough — no prototype surgery on the global object.
  if (typeof scope.DedicatedWorkerGlobalScope === "undefined") {
    scope.DedicatedWorkerGlobalScope = class DedicatedWorkerGlobalScope {
      static [Symbol.hasInstance](value: unknown) {
        return value === globalThis;
      }
    };
  }

  const storageApi = {
    getDirectory: async () => root,
  };

  const existing = (globalThis as { navigator?: { storage?: unknown } }).navigator;
  if (existing) {
    Object.defineProperty(existing, "storage", {
      value: storageApi,
      configurable: true,
      writable: true,
    });
  } else {
    scope.navigator = { storage: storageApi };
  }
}
