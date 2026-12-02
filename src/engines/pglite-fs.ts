/**
 * PGlite's filesystem, stored in the Durable Object's SQLite.
 *
 * PGlite is a synchronous Postgres: while it runs a query it cannot await, so
 * the filesystem it sees must answer synchronously. `BaseFilesystem` is the
 * seam for that — it hands Emscripten a POSIX-shaped API and calls these
 * methods from inside the wasm call stack.
 *
 * The store is two tables:
 *
 *   pglite_files  one row per file or directory: path, mode, size, times
 *   pglite_pages  one row per 8 KiB page, so a write touches only its pages
 *
 * Pages rather than whole files because Postgres writes WAL in 8 KiB records
 * and fsyncs constantly; storing a file as one blob would rewrite megabytes on
 * every checkpoint.
 *
 * Durability: `syncToFs` asks the object to commit. A Durable Object already
 * commits the writes of one event atomically, so this is a barrier rather than
 * a transaction boundary — but PGlite calls it after each query and expects the
 * bytes to be there when it returns.
 */

import { BaseFilesystem, ERRNO_CODES } from "@electric-sql/pglite/basefs";

export const PAGE_SIZE = 8192;

const DIRECTORY = 0o040000;
const FILE = 0o100000;
const BLOCK_SIZE = 4096;

export interface PgliteStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): {
      toArray(): Array<Record<string, unknown>>;
      readonly columnNames: string[];
    };
  };
  sync?(): Promise<void>;
  transactionSync?<T>(fn: () => T): T;
}

export interface FsStats {
  dev: number;
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  blksize: number;
  blocks: number;
  atime: number;
  mtime: number;
  ctime: number;
}

/**
 * Raise an Emscripten filesystem error.
 *
 * `errno` must be the *number*: Emscripten's FS catches its own `ErrnoError` by
 * reading `.errno` and converting it to `-errno` for the wasm call. A plain
 * Error — or a string `code` — is not recognised, so a perfectly ordinary
 * ENOENT (Postgres probing for a WAL segment that does not exist yet) escapes
 * as a fatal exception instead of being handled.
 */
const fail = (code: keyof typeof ERRNO_CODES, path: string): never => {
  // `code` must be the *number*. PGlite's mount wrapper does
  // `throw s.code ? new ErrnoError(s.code) : s`, and `ErrnoError` stores its
  // argument in `.errno` untouched — so a string name leaves `errno: "ENOENT"`,
  // which Emscripten's syscall layer does not recognise, and an ordinary
  // missing file escapes as a fatal error instead of returning -ENOENT.
  const errno = (ERRNO_CODES as Record<string, number>)[String(code)];
  const error = new Error(`${String(code)}: ${path}`) as Error & { code?: number };
  error.code = errno;
  throw error;
};

/**
 * PGlite's mount point.
 *
 * Emscripten's own paths start with it (`/pglite/data/PG_VERSION`) while the
 * mounted filesystem sees the contents (`/PG_VERSION`). Both arrive here — the
 * mount's root node is looked up by its Emscripten path — so the prefix is
 * stripped and the two spellings mean the same file.
 */
const MOUNT_ROOT = "/pglite/data";

/** Absolute, no `.`/`..`, no trailing slash, no mount root. */
const normalize = (path: string): string => {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..")) fail("EINVAL", path);
  const absolute = `/${parts.join("/")}`;
  if (absolute === MOUNT_ROOT) return "/";
  if (absolute.startsWith(`${MOUNT_ROOT}/`)) return absolute.slice(MOUNT_ROOT.length);
  return absolute;
};

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/";
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * A byte view *over the caller's memory*.
 *
 * Emscripten hands over `HEAP8` — an `Int8Array` — and expects the bytes to
 * land in it. `new Uint8Array(int8)` would copy, so the write would silently go
 * nowhere; the view has to share the buffer.
 */
const asView = (buffer: ArrayBufferView | ArrayBuffer | ArrayLike<number>): Uint8Array => {
  if (ArrayBuffer.isView(buffer)) {
    const view = buffer as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  return new Uint8Array(buffer as ArrayLike<number>);
};

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  return new Uint8Array(0);
};

interface FileRow {
  id: number;
  path: string;
  mode: number;
  size: number;
  atime: number;
  mtime: number;
  ctime: number;
}

interface Handle {
  id: number;
  path: string;
  position: number;
  flags: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS pglite_files (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     path TEXT NOT NULL UNIQUE,
     mode INTEGER NOT NULL,
     size INTEGER NOT NULL DEFAULT 0,
     atime INTEGER NOT NULL,
     mtime INTEGER NOT NULL,
     ctime INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS pglite_pages (
     file_id INTEGER NOT NULL,
     page INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (file_id, page)
   )`,
  `CREATE TABLE IF NOT EXISTS pglite_meta (
     key TEXT PRIMARY KEY,
     value TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS pglite_pending (
     seq INTEGER PRIMARY KEY,
     data BLOB NOT NULL
   )`,
];

export class SqliteFilesystem extends BaseFilesystem {
  #sql: PgliteStorage["sql"];
  #storage: PgliteStorage;
  #handles = new Map<number, Handle>();
  #nextHandle = 1;
  #install: (mod: unknown) => void;

  constructor(storage: PgliteStorage, install: (mod: unknown) => void = () => {}) {
    // The mount point, passed explicitly: `BaseFilesystem` mounts at
    // `this.dataDir`, and with it undefined it mounts at nothing — Postgres
    // then reports its data directory as missing.
    super(MOUNT_ROOT);
    this.#storage = storage;
    this.#sql = storage.sql;
    this.#install = install;
    for (const statement of SCHEMA) this.#exec(statement);
    // The root must exist before anything looks it up: `lstat("/")` is the
    // first call Emscripten's filesystem makes.
    if (!this.#row("/")) this.#mkdirOne("/", DIRECTORY | 0o700);
  }

  // --- plumbing ------------------------------------------------------------

  /** Always drain: an unconsumed cursor keeps its statement open. */
  #exec(query: string, ...bindings: unknown[]): Array<Record<string, unknown>> {
    return this.#sql.exec(query, ...bindings).toArray();
  }

  #row(path: string): FileRow | undefined {
    return this.#exec(`SELECT * FROM pglite_files WHERE path = ?`, normalize(path))[0] as
      | unknown as FileRow | undefined;
  }

  #must(path: string): FileRow {
    const row = this.#row(path);
    if (!row) fail("ENOENT", path);
    return row!;
  }

  #touch(id: number): void {
    const now = Date.now();
    this.#exec(`UPDATE pglite_files SET mtime = ?, ctime = ? WHERE id = ?`, now, now, id);
  }

  // --- Emscripten hooks ----------------------------------------------------

  async init(pg: unknown, options: Record<string, unknown>): Promise<{ emscriptenOpts: any }> {
    const result = await super.init(pg as never, options as never);
    const opts = result.emscriptenOpts as { preRun?: Array<(mod: unknown) => void> };

    // The mount point's *parent* has to exist before `BaseFilesystem` mounts
    // at it: it calls `FS.mkdir("/pglite/data")`, which is not recursive, so
    // without `/pglite` the mount never happens and Postgres reports the data
    // directory as missing. PGlite's own `loadDataDir` path created these as a
    // side effect of unpacking a tarball; we unpack ourselves, so we create them.
    const mkdirs = (mod: unknown) => {
      const FS = (mod as { FS: { mkdirTree(path: string): void; analyzePath(p: string): { exists: boolean } } }).FS;
      if (!FS.analyzePath("/pglite").exists) FS.mkdirTree("/pglite");
    };

    // `preRun` receives the Emscripten Module before the runtime starts, which
    // is the only moment at which `addFunction` can be replaced — see
    // `installCallbacks`.
    opts.preRun = [mkdirs, ...(opts.preRun ?? []), this.#install];
    return result;
  }

  async syncToFs(): Promise<void> {
    // The object commits one event's writes atomically; this is the barrier
    // PGlite waits on before it reports a query as durable.
    await this.#storage.sync?.();
  }

  // --- the POSIX surface ---------------------------------------------------

  chmod(path: string, mode: number): void {
    const row = this.#must(path);
    this.#exec(`UPDATE pglite_files SET mode = ? WHERE id = ?`, mode, row.id);
  }

  chown(): void {
    // Single-user store: ownership is not modelled, and Postgres never asks.
  }

  close(fd: number): void {
    this.#handles.delete(fd);
  }

  fstat(fd: number): FsStats {
    const handle = this.#handles.get(fd);
    if (!handle) {
      fail("EBADF", String(fd));
    }
    const open = handle!;
    return this.#stats(this.#must(open.path));
  }

  lstat(path: string): FsStats {
    return this.#stats(this.#must(path));
  }

  stat(path: string): FsStats {
    return this.#stats(this.#must(path));
  }

  #stats(row: FileRow): FsStats {
    return {
      dev: 1,
      ino: row.id,
      mode: row.mode,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size: row.size,
      blksize: BLOCK_SIZE,
      blocks: Math.ceil(row.size / BLOCK_SIZE),
      atime: new Date(row.atime),
      mtime: new Date(row.mtime),
      ctime: new Date(row.ctime),
    } as unknown as FsStats;
  }

  mkdir(path: string, options: { recursive?: boolean; mode?: number } = {}): void {
    const target = normalize(path);
    if (options.recursive) {
      const parts = target.split("/").filter(Boolean);
      let current = "";
      for (const part of parts) {
        current += `/${part}`;
        if (!this.#row(current)) this.#mkdirOne(current, options.mode ?? DIRECTORY | 0o755);
      }
      return;
    }
    if (this.#row(target)) fail("EEXIST", path);
    this.#mkdirOne(target, options.mode ?? DIRECTORY | 0o755);
  }

  #mkdirOne(path: string, mode: number): void {
    const now = Date.now();
    this.#exec(
      `INSERT INTO pglite_files (path, mode, size, atime, mtime, ctime) VALUES (?, ?, 0, ?, ?, ?)`,
      path,
      mode,
      now,
      now,
      now,
    );
  }

  open(path: string, flags = "r", mode = FILE | 0o644): number {
    const target = normalize(path);
    const existing = this.#row(target);
    const writing = flags.includes("w") || flags.includes("a") || flags.includes("+");

    if (!existing) {
      if (!writing) fail("ENOENT", path);
      this.#exec(
        `INSERT INTO pglite_files (path, mode, size, atime, mtime, ctime) VALUES (?, ?, 0, ?, ?, ?)`,
        target,
        mode,
        Date.now(),
        Date.now(),
        Date.now(),
      );
    } else if (flags.startsWith("w")) {
      this.#truncateRow(existing.id, 0);
    }

    const row = this.#must(target);
    const fd = this.#nextHandle++;
    this.#handles.set(fd, {
      id: row.id,
      path: target,
      position: flags.startsWith("a") ? row.size : 0,
      flags,
    });
    return fd;
  }

  readdir(path: string): string[] {
    const target = normalize(path);
    const row = this.#must(target);
    if ((row.mode & DIRECTORY) === 0) fail("ENOTDIR", path);
    return this.#exec(`SELECT path FROM pglite_files WHERE path <> ?`, target)
      .map((candidate) => String(candidate.path))
      .filter((candidate) => parentOf(candidate) === target)
      .map((candidate) => baseName(candidate))
      .sort();
  }

  read(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number {
    const handle = this.#handles.get(fd);
    if (!handle) {
      fail("EBADF", String(fd));
    }
    const open = handle!;
    const row = this.#must(open.path);
    const start = position === null || position === undefined || position < 0 ? open.position : position;
    if (start >= row.size || length === 0) return 0;

    const end = Math.min(start + length, row.size);
    const first = Math.floor(start / PAGE_SIZE);
    const last = Math.floor((end - 1) / PAGE_SIZE);
    const pages = this.#exec(
      `SELECT page, data FROM pglite_pages WHERE file_id = ? AND page BETWEEN ? AND ? ORDER BY page`,
      row.id,
      first,
      last,
    );

    let written = 0;
    for (const page of pages) {
      const index = Number(page.page);
      const data = asBytes(page.data);
      const pageStart = index * PAGE_SIZE;
      const from = Math.max(start, pageStart);
      const to = Math.min(end, pageStart + data.length);
      if (to <= from) continue;
      asView(buffer).set(data.subarray(from - pageStart, to - pageStart), offset + (from - start));
      written += to - from;
    }

    if (position === null || position === undefined || position < 0) open.position = start + written;
    this.#exec(`UPDATE pglite_files SET atime = ? WHERE id = ?`, Date.now(), row.id);
    return written;
  }

  write(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number {
    const handle = this.#handles.get(fd);
    if (!handle) fail("EBADF", String(fd));
    const open = handle!;
    // No flag check: Emscripten opens a file it is about to write with the
    // flags *it* derived (often plain "r" for a freshly created node) and then
    // calls `write` on that descriptor. Permission is Emscripten's business;
    // refusing here turns an ordinary file creation into EBADF.
    const row = this.#must(open.path);
    const start = position === null || position === undefined || position < 0 ? open.position : position;
    const end = start + length;
    // Emscripten hands over a view into its heap; not every runtime gives a
    // Uint8Array with `subarray`, so normalise before slicing.
    const view = asView(buffer);

    for (let pageIndex = Math.floor(start / PAGE_SIZE); pageIndex <= Math.floor((end - 1) / PAGE_SIZE); pageIndex++) {
      const pageStart = pageIndex * PAGE_SIZE;
      const from = Math.max(start, pageStart);
      const to = Math.min(end, pageStart + PAGE_SIZE);
      const existing = this.#exec(
        `SELECT data FROM pglite_pages WHERE file_id = ? AND page = ?`,
        row.id,
        pageIndex,
      )[0];
      const page = existing ? new Uint8Array(asBytes(existing.data)) : new Uint8Array(PAGE_SIZE);
      const source = view.subarray(offset + (from - start), offset + (to - start));
      if (page.length < PAGE_SIZE) {
        const grown = new Uint8Array(PAGE_SIZE);
        grown.set(page);
        grown.set(source, from - pageStart);
        this.#putPage(row.id, pageIndex, grown);
      } else {
        page.set(source, from - pageStart);
        this.#putPage(row.id, pageIndex, page);
      }
    }

    const size = Math.max(row.size, end);
    this.#exec(`UPDATE pglite_files SET size = ?, mtime = ?, ctime = ? WHERE id = ?`, size, Date.now(), Date.now(), row.id);
    if (position === null || position === undefined || position < 0) open.position = end;
    return length;
  }

  #putPage(fileId: number, page: number, data: Uint8Array): void {
    this.#exec(
      `INSERT INTO pglite_pages (file_id, page, data) VALUES (?, ?, ?)
       ON CONFLICT (file_id, page) DO UPDATE SET data = excluded.data`,
      fileId,
      page,
      data,
    );
  }

  rename(oldPath: string, newPath: string): void {
    const from = normalize(oldPath);
    const to = normalize(newPath);
    const row = this.#must(from);

    // POSIX `rename` replaces the destination. Postgres relies on it: it writes
    // `x.tmp` and renames over `x` on every checkpoint, and a plain EEXIST
    // there is a fatal "File exists" mid-checkpoint.
    const existing = this.#row(to);
    if (existing) {
      if (existing.id === row.id) return;
      this.#exec(`DELETE FROM pglite_pages WHERE file_id = ?`, existing.id);
      this.#exec(`DELETE FROM pglite_files WHERE id = ?`, existing.id);
    }

    this.#exec(`UPDATE pglite_files SET path = ? WHERE id = ?`, to, row.id);
    if ((row.mode & DIRECTORY) !== 0) {
      // Move the subtree with it: a rename of a directory is a rename of every
      // path under it, and Postgres does exactly that at startup.
      for (const child of this.#exec(`SELECT id, path FROM pglite_files WHERE path LIKE ?`, `${from}/%`)) {
        const path = String(child.path);
        this.#exec(`UPDATE pglite_files SET path = ? WHERE id = ?`, `${to}${path.slice(from.length)}`, Number(child.id));
      }
    }
  }

  rmdir(path: string): void {
    const target = normalize(path);
    const row = this.#must(target);
    if ((row.mode & DIRECTORY) === 0) fail("ENOTDIR", path);
    const children = this.#exec(`SELECT path FROM pglite_files WHERE path LIKE ?`, `${target}/%`);
    if (children.length > 0) fail("ENOTEMPTY", path);
    this.#exec(`DELETE FROM pglite_files WHERE id = ?`, row.id);
  }

  truncate(path: string, len: number): void {
    this.#truncateRow(this.#must(path).id, len);
  }

  #truncateRow(fileId: number, len: number): void {
    if (len === 0) this.#exec(`DELETE FROM pglite_pages WHERE file_id = ?`, fileId);
    else {
      const keep = Math.floor((len - 1) / PAGE_SIZE);
      this.#exec(`DELETE FROM pglite_pages WHERE file_id = ? AND page > ?`, fileId, keep);
      const last = this.#exec(
        `SELECT data FROM pglite_pages WHERE file_id = ? AND page = ?`,
        fileId,
        keep,
      )[0];
      if (last) {
        const data = asBytes(last.data);
        const trimmed = new Uint8Array(PAGE_SIZE);
        trimmed.set(data.subarray(0, Math.min(data.length, len - keep * PAGE_SIZE)));
        this.#putPage(fileId, keep, trimmed);
      }
    }
    this.#exec(`UPDATE pglite_files SET size = ?, mtime = ?, ctime = ? WHERE id = ?`, len, Date.now(), Date.now(), fileId);
  }

  unlink(path: string): void {
    const row = this.#must(path);
    if ((row.mode & DIRECTORY) !== 0) fail("EISDIR", path);
    this.#exec(`DELETE FROM pglite_pages WHERE file_id = ?`, row.id);
    this.#exec(`DELETE FROM pglite_files WHERE id = ?`, row.id);
  }

  utimes(path: string, atime: number, mtime: number): void {
    const row = this.#must(path);
    this.#exec(
      `UPDATE pglite_files SET atime = ?, mtime = ?, ctime = ? WHERE id = ?`,
      atime * 1000,
      mtime * 1000,
      Date.now(),
      row.id,
    );
  }

  writeFile(
    path: string,
    data: string | Uint8Array,
    options: { encoding?: string; mode?: number; flag?: string } = {},
  ): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const target = normalize(path);
    const existing = this.#row(target);
    if (existing) {
      this.#truncateRow(existing.id, 0);
    } else {
      this.#exec(
        `INSERT INTO pglite_files (path, mode, size, atime, mtime, ctime) VALUES (?, ?, 0, ?, ?, ?)`,
        target,
        options.mode ?? FILE | 0o644,
        Date.now(),
        Date.now(),
        Date.now(),
      );
    }
    if (bytes.length === 0) return;
    const row = this.#must(target);
    for (let pageIndex = 0; pageIndex * PAGE_SIZE < bytes.length; pageIndex++) {
      const page = new Uint8Array(PAGE_SIZE);
      page.set(bytes.subarray(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE));
      this.#putPage(row.id, pageIndex, page);
    }
    this.#exec(
      `UPDATE pglite_files SET size = ?, mtime = ?, ctime = ? WHERE id = ?`,
      bytes.length,
      Date.now(),
      Date.now(),
      row.id,
    );
  }

  // --- the host's own concerns ---------------------------------------------

  /** Bytes the cluster occupies, for `/info` and the fold trigger. */
  bytes(): number {
    const row = this.#exec(
      `SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM pglite_pages`,
    )[0];
    return Number(row?.bytes ?? 0);
  }

  /** Every file, for the cluster image. */
  listFiles(): Array<{ path: string; mode: number; size: number }> {
    return this.#exec(`SELECT path, mode, size FROM pglite_files ORDER BY path`).map((row) => ({
      path: String(row.path),
      mode: Number(row.mode),
      size: Number(row.size),
    }));
  }

  /**
   * Has a cluster been initialised (or restored) yet?
   *
   * The mount root is PGlite's data directory, so what this filesystem sees is
   * its *contents*: `PG_VERSION` is written by initdb and by every restore.
   */
  hasCluster(): boolean {
    return this.#row("/PG_VERSION") !== undefined;
  }

  /**
   * Drop every file, so a restore starts from nothing.
   *
   * The root is recreated immediately: Emscripten looks the mount point up as
   * the mounted filesystem's root node, and a filesystem with no root is one
   * Postgres cannot open its data directory in.
   */
  clear(): void {
    this.#exec(`DELETE FROM pglite_pages`);
    this.#exec(`DELETE FROM pglite_files`);
    this.#mkdirOne("/", DIRECTORY | 0o700);
  }

  /** A data directory waiting to be loaded at the next open. */
  pending(): Uint8Array | null {
    const rows = this.#exec(`SELECT data FROM pglite_pending ORDER BY seq`);
    if (rows.length === 0) return null;
    const chunks = rows.map((row) => asBytes(row.data));
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  }

  /** Stage a data directory; `open` loads it and clears the staging rows. */
  stage(bytes: Uint8Array): void {
    this.#exec(`DELETE FROM pglite_pending`);
    const chunk = 256 * 1024;
    for (let seq = 0; seq * chunk < bytes.length; seq++) {
      this.#exec(
        `INSERT INTO pglite_pending (seq, data) VALUES (?, ?)`,
        seq,
        bytes.subarray(seq * chunk, Math.min((seq + 1) * chunk, bytes.length)),
      );
    }
  }

  unstage(): void {
    this.#exec(`DELETE FROM pglite_pending`);
  }
}
