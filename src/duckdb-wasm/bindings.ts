/**
 * DuckDB, driven in-thread.
 *
 * The npm package cannot be used here for a reason that has nothing to do with
 * wasm: every build of it runs the database **behind a Web Worker**, so the
 * entry point spawns a worker, posts it a message and awaits the reply. Under
 * workerd the reply never arrives, and the await hangs — a hang, not an error,
 * which is why this looked like an instantiation problem for a long time. The
 * `blocking` builds skip the worker but fetch the module relative to
 * `import.meta.url` and branch on `process.platform`.
 *
 * This file is the alternative: instantiate the module we ship as a binding,
 * call DuckDB's own C API for wasm (`duckdb_web_*`), and keep everything on the
 * calling thread. See `README.md` for how the module is built.
 *
 * ## The C API's shape
 *
 * Most functions take a pointer to a three-double "response" struct and write
 * `[status, dataPtr, dataSize]` into it. Status 0 is success, 1..255 is an error
 * whose `dataPtr` holds the message, and 256 means "retry". `connect` is the
 * exception: it returns the connection handle directly.
 *
 * ## The filesystem
 *
 * DuckDB's wasm build cannot create files. Its `WebFileSystem` hands a file it
 * has never seen to the host runtime, and if that runtime cannot produce a
 * buffer, opening the database fails with `Function not implemented` — there is
 * no emscripten filesystem behind it (`FILESYSTEM=0`). So we produce one: on
 * first open, we hand DuckDB the image we hold for that path (or an empty
 * buffer for a new database) and the C++ side takes ownership, switching the
 * file to an in-memory buffer where all reads and writes happen in wasm. From
 * then on the only interaction is `copyFileToBuffer` to get the image back out.
 */

import { signS3Request, s3Url, type S3Credentials } from "./sigv4.ts";
import createDuckDB from "./duckdb-base.js";
import wasmModule from "./duckdb-base.wasm";
import seedDatabase from "./seed.data";
import type { DuckDBWasmModule } from "./duckdb-base.js";

/** `WASMResponse` from `lib/include/duckdb/web/utils/wasm_response.h`. */
const RESPONSE_BYTES = 3 * 8;

/** `OpenedFile` from `lib/src/io/web_filesystem.cc`. */
const OPENED_FILE_BYTES = 3 * 8;

const STATUS_SUCCESS = 0;
const STATUS_RETRY = 256;

/** `s3://bucket/key` → the HTTPS URL it names, honouring a custom endpoint. */
function remoteUrl(name: string, options: RemoteOptions): string {
  if (!name.startsWith("s3://")) return name;
  const [bucket, ...rest] = name.slice("s3://".length).split("/");
  if (!bucket || rest.length === 0) throw new DuckDBError(`duckdb: ${name} is not an s3 object path`);
  return s3Url(bucket, rest.join("/"), options.region ?? "us-east-1", options.endpoint);
}

/** Schemes this host serves from bytes it fetched. */
const REMOTE_SCHEMES = /^(https?|s3|s3a|s3n|gcs|gs|r2):\/\//;

function isRemoteFile(image: Image): image is RemoteFile {
  return (image as RemoteFile).kind === "remote";
}

function isRemote(path: string): boolean {
  return REMOTE_SCHEMES.test(path);
}

/**
 * Give the glue a `location` it can read.
 *
 * Emscripten's preamble computes a script directory with `self.location.href`
 * so it can resolve assets relative to the module. Nothing here is resolved
 * that way — the module arrives already compiled, as a `CompiledWasm` binding —
 * but the line runs anyway, and a deployed Worker has no `location` at all:
 * `wrangler dev` papers over it with a build-time `define`, so the failure only
 * appears in production ("Cannot read properties of undefined (reading
 * 'href')"). Defining a harmless one costs nothing and removes the dependence
 * on build configuration.
 */
function installLocation(): void {
  const scope = globalThis as { location?: { href?: string } };
  if (scope.location?.href) return;
  try {
    Object.defineProperty(globalThis, "location", {
      value: { href: "file:///duckdb/duckdb-base.js" },
      configurable: true,
      writable: true,
    });
  } catch {
    // A host that refuses the definition has a `location` already.
  }
}

/** `FileFlags::FILE_FLAGS_NULL_IF_NOT_EXISTS`. */
const FILE_FLAG_NULL_IF_NOT_EXISTS = 1 << 7;

/** `DuckDBAccessMode` from `lib/include/duckdb/web/config.h`. */
const ACCESS_MODE_READ_WRITE = 3;

/** `WebFileSystem::DataProtocol`. */
const PROTOCOL_BUFFER = 0;
const PROTOCOL_NODE_FS = 1;

/** Thrown for anything the engine reports through its status code. */
export class DuckDBError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuckDBError";
  }
}

export interface RemoteOptions {
  /** For `s3://` names. Without them the request is unsigned, which only public buckets accept. */
  credentials?: S3Credentials;
  /** S3 region, or `auto` for R2. Defaults to `us-east-1`. */
  region?: string;
  /** A non-AWS endpoint, addressed path-style (`https://host/bucket/key`). */
  endpoint?: string;
  /** Bytes per fetched chunk. Default 1 MiB. */
  chunkSize?: number;
  /** Total bytes this file may pull. Default 64 MiB. */
  maxBytes?: number;
  fetch?: typeof fetch;
}

export interface DuckDBConfig {
  path?: string;
  accessMode?: number;
  useDirectIO?: boolean;
  query?: {
    castBigIntToDouble?: boolean;
    castTimestampToDate?: boolean;
    castDurationToTime64?: boolean;
    castDecimalToDouble?: boolean;
  };
}

interface Response {
  status: number;
  data: number;
  size: number;
}

/**
 * A file the host serves from object storage, one chunk at a time.
 *
 * DuckDB's reads are synchronous and a range GET is not, so a miss cannot be
 * served on the spot: it is recorded and the statement is retried once the host
 * has the bytes. See {@link DuckDB.queryRemote}.
 */
export interface RemoteFile {
  kind: "remote";
  /** The name SQL uses, e.g. `s3://bucket/key`. */
  name: string;
  size: number;
  chunkSize: number;
  chunks: Map<number, Uint8Array>;
  /** Fetch `[start, end)`; the host signs it if the store needs signing. */
  fetch: (start: number, end: number) => Promise<Uint8Array>;
}

export interface FileRange {
  file: RemoteFile;
  start: number;
  end: number;
}

type Image = Uint8Array | RemoteFile;

interface FileInfo {
  cacheEpoch?: number;
  fileId?: number;
  fileName?: string;
  dataProtocol?: number;
  dataUrl?: string | null;
}

// -----------------------------------------------------------------------------
// The C API's calling convention

function callSRet(
  mod: DuckDBWasmModule,
  name: string,
  argTypes: string[],
  args: unknown[],
): Response {
  const stack = mod.stackSave();
  try {
    const response = mod.stackAlloc(RESPONSE_BYTES);
    mod.ccall(name, null, ["number", ...argTypes], [response, ...args]);
    // Read through the byte heap: emscripten keeps its typed views module-local,
    // so `HEAPF64` is not reachable from the module object. The view is built
    // after the call, because a growing heap replaces the underlying buffer.
    const view = new DataView(mod.HEAPU8.buffer, response, RESPONSE_BYTES);
    return {
      status: view.getFloat64(0, true),
      data: view.getFloat64(8, true),
      size: view.getFloat64(16, true),
    };
  } finally {
    mod.stackRestore(stack);
  }
}

/**
 * The same calling convention, for an export that may suspend.
 *
 * JSPI turns a suspending export into a promise, so the response buffer is only
 * complete once the promise settles. The stack frame is held across the await
 * for that reason: the wasm stack is preserved through a suspension, and
 * restoring early would let another call overwrite the response.
 */
async function callSRetAsync(
  mod: DuckDBWasmModule,
  name: string,
  argTypes: string[],
  args: unknown[],
): Promise<Response> {
  const stack = mod.stackSave();
  try {
    const response = mod.stackAlloc(RESPONSE_BYTES);
    const pending = mod.ccall(name, null, ["number", ...argTypes], [response, ...args]) as unknown;
    if (pending && typeof (pending as { then?: unknown }).then === "function") {
      await (pending as Promise<unknown>);
    }
    const view = new DataView(mod.HEAPU8.buffer, response, RESPONSE_BYTES);
    return {
      status: view.getFloat64(0, true),
      data: view.getFloat64(8, true),
      size: view.getFloat64(16, true),
    };
  } finally {
    mod.stackRestore(stack);
  }
}

/** Read a string out of the response buffer and release it. */
function readString(mod: DuckDBWasmModule, response: Response): string {
  const bytes = copyOut(mod, response);
  dropResponse(mod);
  return new TextDecoder().decode(bytes);
}

/** Copy bytes out of the response buffer and release it. */
function copyOut(mod: DuckDBWasmModule, response: Response): Uint8Array {
  const bytes =
    response.data && response.size
      ? new Uint8Array(mod.HEAPU8.subarray(response.data, response.data + response.size))
      : new Uint8Array(0);
  dropResponse(mod);
  return bytes;
}

function dropResponse(mod: DuckDBWasmModule): void {
  mod.ccall("duckdb_web_clear_response", null, [], []);
}

/** Throw a wasm exception carrying a message, so DuckDB reports it as a status. */
function failWith(mod: DuckDBWasmModule, message: string): void {
  mod.ccall("duckdb_web_fail_with", null, ["string"], [message]);
}

// -----------------------------------------------------------------------------
// Files

/**
 * The images this host can serve to DuckDB, keyed by path.
 *
 * DuckDB takes ownership of a buffer once we hand it over, so this map is the
 * *last known* image rather than live state: after a write, the C++ side holds
 * the truth and {@link DuckDB.snapshot} reads it back out.
 */
/**
 * A copy of the blank database every new graph starts from.
 *
 * The copy matters: writes go into this array, and handing out the shared seed
 * would leak one graph's schema into the next.
 */
function cloneSeed(): Uint8Array {
  return new Uint8Array(seedDatabase as unknown as ArrayBuffer).slice();
}

class Files {
  /** What this host holds for each path. DuckDB reads and writes through here. */
  readonly images = new Map<string, Image>();
  /** Ranges DuckDB asked for that the host does not have yet. */
  readonly misses: FileRange[] = [];
  /** The database file this host opened; everything else is scratch. */
  primary: string | null = null;
  readonly #info = new Map<number, FileInfo>();
  readonly #paths = new Map<number, string>();

  /** Which path a file id refers to, asked once per id. */
  path(mod: DuckDBWasmModule, fileId: number): string | null {
    const known = this.#paths.get(fileId);
    if (known) return known;
    const cached = this.#info.get(fileId);
    const response = callSRet(mod, "duckdb_web_fs_get_file_info_by_id", ["number", "number"], [
      fileId,
      cached?.cacheEpoch ?? 0,
    ]);
    if (response.status !== STATUS_SUCCESS) {
      failWith(mod, readString(mod, response));
      return null;
    }
    // A null payload means the cache epoch still matches what we hold.
    if (!response.size) {
      dropResponse(mod);
      const path = cached?.dataUrl ?? cached?.fileName ?? null;
      if (path) this.#paths.set(fileId, path);
      return path;
    }
    const info = JSON.parse(new TextDecoder().decode(copyOut(mod, response))) as FileInfo | null;
    if (!info) return null;
    this.#info.set(fileId, info);
    const path = info.dataUrl ?? info.fileName ?? null;
    if (path) this.#paths.set(fileId, path);
    return path;
  }

  /**
   * Report a file as open, without handing over a buffer.
   *
   * Returning a buffer would make the C++ side take ownership and keep the file
   * in wasm memory, which works but hides the bytes we need for snapshots.
   * Reporting `file_buffer = 0` keeps the file on the host side of the bridge,
   * where {@link read} and {@link write} serve it — so this map stays the
   * single source of truth.
   */
  open(mod: DuckDBWasmModule, fileId: number, flags: number): number {
    const path = this.path(mod, fileId);
    if (!path) {
      failWith(mod, `duckdb: unknown file id ${fileId}`);
      return 0;
    }
    let image = this.images.get(path);
    if (!image && isRemote(path)) {
      // A remote file that was not prefetched: answer "no such file" so DuckDB
      // reports it instead of inventing an empty one.
      failWith(mod, `duckdb: ${path} has not been fetched by the host`);
      return 0;
    }
    if (image && isRemoteFile(image)) {
      // A paged remote file: report the size and keep the bytes here, so reads
      // can be served chunk by chunk (and can fail with a miss the host fills).
      const opened = mod._malloc(OPENED_FILE_BYTES);
      if (!opened) {
        failWith(mod, "duckdb: out of memory opening a remote file");
        return 0;
      }
      const view = new DataView(mod.HEAPU8.buffer, opened, OPENED_FILE_BYTES);
      view.setFloat64(0, image.size, true);
      view.setFloat64(8, 0, true);
      view.setFloat64(16, 0, true);
      return opened;
    }
    if (!image) {
      // The existence probe answers "no such file" only when there is none:
      // DuckDB asks this before deciding to create a database, and a lie in the
      // other direction ("exists") makes it refuse the file as corrupt. This
      // used to be unconditional, because the page buffer pinned the first
      // handle it was given for a path — but the page buffer is bypassed
      // (`useDirectIO`), so a read-only handle no longer sticks.
      if (flags & FILE_FLAG_NULL_IF_NOT_EXISTS) return 0;
      // A database DuckDB has never seen starts from the blank image: a
      // zero-byte file is "exists but is not a valid database" to DuckDB, and
      // nothing in this build lets it initialise one itself. Scratch files —
      // the write-ahead log — start empty.
      image = path === this.primary ? cloneSeed() : new Uint8Array(0);
      this.images.set(path, image);
    }
    // A remote file is handed over as a buffer: DuckDB takes ownership and does
    // its own reads (parquet seeks all over the file), so no per-read crossing.
    // Local files stay on the host side, where `snapshot` can read them back.
    let buffer = 0;
    if (isRemote(path)) {
      buffer = mod._malloc(Math.max(image.byteLength, 1));
      if (!buffer) {
        failWith(mod, "duckdb: out of memory handing over a remote file");
        return 0;
      }
      mod.HEAPU8.set(image, buffer);
    }

    const opened = mod._malloc(OPENED_FILE_BYTES);
    if (!opened) {
      if (buffer) mod._free(buffer);
      failWith(mod, "duckdb: out of memory opening a database file");
      return 0;
    }
    // `OpenedFile { double file_size; double file_buffer; double file_last_modification; }`
    const view = new DataView(mod.HEAPU8.buffer, opened, OPENED_FILE_BYTES);
    view.setFloat64(0, image.byteLength, true);
    view.setFloat64(8, buffer, true);
    view.setFloat64(16, 0, true);
    return opened;
  }

  read(mod: DuckDBWasmModule, fileId: number, ptr: number, bytes: number, location: number): number {
    const path = this.path(mod, fileId);
    const image = path ? this.images.get(path) : undefined;
    if (!image) return 0;
    if (isRemoteFile(image)) return this.#readRemote(mod, image, ptr, bytes, location);
    if (location >= image.byteLength) return 0;
    const count = Math.min(bytes, image.byteLength - location);
    mod.HEAPU8.set(image.subarray(location, location + count), ptr);
    return count;
  }

  /**
   * Serve a read from a paged remote file.
   *
   * Everything in one chunk is copied; anything else records the miss and fails
   * the statement, which the host then answers by fetching and retrying. A short
   * read would be worse than a failure: DuckDB would take truncated data as the
   * end of the file.
   */
  #readRemote(
    mod: DuckDBWasmModule,
    file: RemoteFile,
    ptr: number,
    bytes: number,
    location: number,
  ): number {
    const start = Math.min(location, file.size);
    const end = Math.min(location + bytes, file.size);
    if (start >= end) return 0;

    const firstChunk = Math.floor(start / file.chunkSize);
    const lastChunk = Math.floor((end - 1) / file.chunkSize);
    for (let index = firstChunk; index <= lastChunk; index++) {
      if (!file.chunks.has(index)) {
        this.misses.push({ file, start: index * file.chunkSize, end: (index + 1) * file.chunkSize });
        failWith(mod, `durelate: ${file.name} needs bytes ${start}-${end}`);
        return 0;
      }
    }

    let written = 0;
    for (let index = firstChunk; index <= lastChunk; index++) {
      const chunk = file.chunks.get(index)!;
      const chunkStart = index * file.chunkSize;
      const from = Math.max(start, chunkStart) - chunkStart;
      const to = Math.min(end, chunkStart + chunk.byteLength) - chunkStart;
      mod.HEAPU8.set(chunk.subarray(from, to), ptr + written);
      written += to - from;
    }
    return written;
  }

  write(mod: DuckDBWasmModule, fileId: number, ptr: number, bytes: number, location: number): number {
    const path = this.path(mod, fileId);
    if (!path) {
      failWith(mod, `duckdb: unknown file id ${fileId}`);
      return 0;
    }
    const existing = this.images.get(path);
    if (existing && isRemoteFile(existing)) {
      failWith(mod, `duckdb: ${path} is read-only`);
      return 0;
    }
    const image = existing ?? new Uint8Array(0);
    const end = location + bytes;
    if (end > image.byteLength) {
      const grown = new Uint8Array(end);
      grown.set(image);
      this.images.set(path, grown);
    }
    const target = this.images.get(path) as Uint8Array;
    target.set(mod.HEAPU8.subarray(ptr, ptr + bytes), location);
    return bytes;
  }

  truncate(mod: DuckDBWasmModule, fileId: number, size: number): void {
    const path = this.path(mod, fileId);
    if (!path) return;
    const existing = this.images.get(path);
    if (existing && isRemoteFile(existing)) return;
    const image = existing ?? new Uint8Array(0);
    if (size === image.byteLength) return;
    const resized = new Uint8Array(size);
    resized.set(image.subarray(0, Math.min(size, image.byteLength)));
    this.images.set(path, resized);
  }

  forget(path: string): void {
    this.images.delete(path);
    for (const [id, known] of this.#paths) if (known === path) this.#paths.delete(id);
  }
}

// -----------------------------------------------------------------------------
// The database

export class DuckDB {
  readonly #mod: DuckDBWasmModule;
  readonly #files: Files;
  #connection = 0;
  #quackServer = 0;

  private constructor(mod: DuckDBWasmModule, files: Files) {
    this.#mod = mod;
    this.#files = files;
  }

  /** Instantiate the module. Cheap enough to do once per object, not per query. */
  static async create(options: { print?: (text: string) => void } = {}): Promise<DuckDB> {
    installLocation();
    const files = new Files();
    const mod = await createDuckDB({
      print: options.print ?? (() => {}),
      printErr: options.print ?? (() => {}),
      // `main()` in the module is empty, and running it would call into a
      // runtime that has nothing to do.
      noInitialRun: true,
      instantiateWasm(imports, receive) {
        // Workers forbid `new WebAssembly.Module` (compilation), not
        // instantiation of a module that is already compiled — and this one
        // arrives compiled, as a `CompiledWasm` binding.
        void WebAssembly.instantiate(wasmModule, imports).then((instance) =>
          receive(instance, wasmModule),
        );
        return {};
      },
    });
    installRuntime(mod, files);
    return new DuckDB(mod, files);
  }

  /** The DuckDB version string. */
  get version(): string {
    return readString(this.#mod, callSRet(this.#mod, "duckdb_web_get_version", [], []));
  }

  /**
   * Open a database at `path`.
   *
   * The first open of a path is what hands DuckDB its image: a file we were
   * given with {@link restore}, or an empty buffer that DuckDB initialises as a
   * new database. After that the path is DuckDB's to read and write in memory.
   */
  open(path: string): void {
    this.#files.primary = path;
    const response = callSRet(this.#mod, "duckdb_web_open", ["string"], [
      JSON.stringify({
        path,
        // DuckDB opens every path that is not `:memory:` read-only by default,
        // which is the right default for a query engine and the wrong one for a
        // database.
        accessMode: ACCESS_MODE_READ_WRITE,
        // Bypass DuckDB's page buffer, so every write reaches this host's
        // storage as it happens. Through the page buffer a checkpoint writes its
        // data blocks and then *loses the header block* — it sits in a cached
        // frame that `duckdb_web_flush_files` does not write back — so the file
        // on disk still describes the database as it was when it was opened, and
        // a restored snapshot comes back empty. See `snapshot` below.
        useDirectIO: true,
      } satisfies DuckDBConfig),
    ]);
    if (response.status !== STATUS_SUCCESS) throw new DuckDBError(readString(this.#mod, response));
    dropResponse(this.#mod);
    this.#connection = this.#mod.ccall("duckdb_web_connect", "number", [], []) as number;
    if (!this.#connection) throw new DuckDBError("duckdb: connect failed");
  }

  /** Run a statement, returning Arrow IPC bytes (empty when it has no result). */
  query(sql: string): Uint8Array {
    return this.#bytes("duckdb_web_query_run", [this.#connection, sql]);
  }

  /**
   * Prepare a statement, returning the engine's statement id.
   *
   * Parameters are *bound*, never interpolated: the host hands DuckDB a JSON
   * array and the engine fills the placeholders itself. A string parameter
   * therefore cannot end a literal or a statement, which is the whole reason
   * this exists rather than `String.replace` on the SQL text.
   */
  prepare(sql: string): number {
    const response = callSRet(this.#mod, "duckdb_web_prepared_create", ["number", "string"], [
      this.#connection,
      sql,
    ]);
    if (response.status !== STATUS_SUCCESS) throw new DuckDBError(readString(this.#mod, response));
    const statement = response.data;
    dropResponse(this.#mod);
    return statement;
  }

  /** Run a prepared statement with positional parameters, as Arrow IPC bytes. */
  runPrepared(statement: number, params: unknown[]): Uint8Array {
    return this.#bytes("duckdb_web_prepared_run", [
      this.#connection,
      statement,
      JSON.stringify(params),
    ]);
  }

  /** Release a prepared statement. Best effort: a closed connection has none. */
  closePrepared(statement: number): void {
    if (!this.#connection) return;
    const response = callSRet(this.#mod, "duckdb_web_prepared_close", ["number", "number"], [
      this.#connection,
      statement,
    ]);
    dropResponse(this.#mod);
    void response;
  }

  /**
   * The database's files, as bytes, keyed by name.
   *
   * A database is not one file: DuckDB keeps its write-ahead log beside the
   * database file and does not fold the log in until a checkpoint, and a
   * checkpoint does not rewrite the header block — so a snapshot of the
   * database file alone restores to an empty catalogue. The file set is the
   * unit of durability.
   *
   * Not `duckdb_web_copy_file_to_buffer`, which opens the file again and is
   * refused while the database holds its write lock ("File is already locked
   * exclusively"). It is also unnecessary: every write lands in the map behind
   * {@link Files.write}, so after a {@link flush} the map *is* the file set.
   */
  /**
   * The database's files, as bytes, keyed by name — the unit of durability.
   *
   * A database is not one file: DuckDB keeps a write-ahead log beside it and
   * holds new data there until a checkpoint folds it into the database file. So
   * a snapshot checkpoints first, and the result is a file set with an empty
   * log.
   *
   * Not `duckdb_web_copy_file_to_buffer`, which opens the file again and is
   * refused while the database holds its write lock ("File is already locked
   * exclusively"). It is also unnecessary: with direct IO every write lands in
   * the map behind {@link Files.write}, so the map *is* what is on disk.
   */
  snapshot(): Record<string, Uint8Array> {
    this.query("CHECKPOINT");
    this.flush();
    // Only the database file. The write-ahead log is a checkpoint artefact and
    // after a checkpoint it holds nothing — and shipping it is actively harmful:
    // a restored log that "exists" sends DuckDB down a replay path that ends in
    // `Aborted()` from inside wasm.
    const primary = this.#files.primary;
    const image = primary ? this.#files.images.get(primary) : undefined;
    // A remote file is an input, never the database, so it is not a snapshot.
    return primary && image && !isRemoteFile(image) ? { [primary]: image } : {};
  }

  /**
   * Hand back a file set from {@link snapshot} for the next {@link open}.
   *
   * Scratch files are ignored: a snapshot carries the database, and letting a
   * restored write-ahead log exist makes DuckDB try to replay it.
   */
  /**
   * Hand the engine a file it may read but must not keep.
   *
   * DuckDB reads it through the same callbacks as any other file, so the bytes
   * never enter wasm memory and the host stays the only holder of them. Drop it
   * with {@link forget} when the statement that needed it has run.
   */
  register(path: string, bytes: Uint8Array): void {
    this.#files.images.set(path, bytes);
  }

  restore(files: Record<string, Uint8Array>): void {
    for (const [name, bytes] of Object.entries(files)) {
      if (name.endsWith(".wal")) continue;
      this.#files.images.set(name, bytes);
    }
  }

  /** Flush buffered writes into the file image. */
  flush(): void {
    this.#mod.ccall("duckdb_web_flush_files", null, [], []);
  }

  /**
   * Fetch a remote file into the host, so SQL can read it by URL.
   *
   * DuckDB's filesystem calls are synchronous and a Durable Object's `fetch` is
   * not, so the host fetches first and DuckDB then reads the bytes as a file.
   * That inversion is the whole adaptation: the database never touches the
   * network, and the host decides what it is allowed to touch.
   */
  async prefetch(url: string, options: { maxBytes?: number; fetch?: typeof fetch } = {}): Promise<number> {
    const limit = options.maxBytes ?? 64 * 1024 * 1024;
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(url);
    if (!response.ok) throw new DuckDBError(`duckdb: ${url} answered ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) {
      throw new DuckDBError(`duckdb: ${url} is ${bytes.byteLength} bytes, over the ${limit} byte limit`);
    }
    this.#files.images.set(url, bytes);
    return bytes.byteLength;
  }

  /**
   * Register a remote file for ranged reads, without fetching its contents.
   *
   * Only the size is fetched (a HEAD), because DuckDB needs it before it reads
   * anything. The bytes come later, a chunk at a time, as the statement asks for
   * them — which is what makes a 2 GB parquet file usable in a Durable Object
   * with 128 MB of memory.
   */
  async attachRemote(name: string, options: RemoteOptions = {}): Promise<number> {
    const fetchImpl = options.fetch ?? fetch;
    const chunkSize = options.chunkSize ?? 1024 * 1024;
    const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    const target = remoteUrl(name, options);

    const request = async (method: string, range?: [number, number]): Promise<globalThis.Response> => {
      const headers: Record<string, string> = {};
      if (range) headers.range = `bytes=${range[0]}-${range[1] - 1}`;
      if (options.credentials) {
        const signed = await signS3Request({
          method,
          url: target,
          credentials: options.credentials,
          region: options.region ?? "us-east-1",
          headers,
        });
        return fetchImpl(target, { method, headers: signed.headers });
      }
      return fetchImpl(target, { method, headers });
    };

    const head = await request("HEAD");
    if (!head.ok) throw new DuckDBError(`duckdb: ${name} answered ${head.status}`);
    const size = Number(head.headers.get("content-length") ?? 0);
    if (!size) throw new DuckDBError(`duckdb: ${name} has no content-length`);
    if (size > maxBytes) {
      throw new DuckDBError(`duckdb: ${name} is ${size} bytes, over the ${maxBytes} byte limit`);
    }

    let fetched = 0;
    const file: RemoteFile = {
      kind: "remote",
      name,
      size,
      chunkSize,
      chunks: new Map(),
      fetch: async (start, end) => {
        fetched += end - start;
        if (fetched > maxBytes) {
          throw new DuckDBError(`duckdb: ${name} has pulled ${fetched} bytes, over the ${maxBytes} byte limit`);
        }
        const response = await request("GET", [start, end]);
        if (!response.ok && response.status !== 206) {
          throw new DuckDBError(`duckdb: ${name} answered ${response.status} for ${start}-${end}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        // A server that ignores Range sends the whole object; keep the part we
        // asked for rather than handing DuckDB the wrong offset.
        return response.status === 206 ? bytes : bytes.subarray(start, end);
      },
    };
    this.#files.images.set(name, file);
    return size;
  }

  /**
   * Run a statement that may need remote bytes, fetching as it goes.
   *
   * DuckDB's reads are synchronous, so a chunk it does not have cannot be waited
   * for: the read records the miss and fails the statement. This runs the
   * statement, fetches whatever it asked for, and runs it again — until it stops
   * asking. Statement re-execution is the price of a synchronous filesystem
   * behind an asynchronous transport; the readahead below keeps the count small.
   */
  async queryRemote(sql: string): Promise<Uint8Array> {
    const inflight = new Map<string, Promise<void>>();
    for (let attempt = 0; attempt < 64; attempt++) {
      this.#files.misses.length = 0;
      try {
        return this.query(sql);
      } catch (error) {
        const misses = this.#files.misses.splice(0);
        if (!misses.length) throw error;
        // Drop the files that were short of bytes. A failed read leaves pages
        // in DuckDB's page buffer that claim to be loaded, so the retry would
        // read poisoned pages instead of asking us again — and would report
        // "no magic bytes" rather than a miss. Dropping the file clears both the
        // filesystem entry and its buffered pages; the next open re-registers it
        // and asks us for the bytes we just fetched.
        for (const name of new Set(misses.map((miss) => miss.file.name))) {
          try {
            const dropped = callSRet(this.#mod, "duckdb_web_fs_drop_file", ["string"], [name]);
            if (dropped.status !== STATUS_SUCCESS) dropResponse(this.#mod);
          } catch {
            // A file that was never fully opened cannot be dropped; nothing to do.
          }
        }
        await Promise.all(
          misses.map((miss) => {
            const key = `${miss.file.name}:${miss.start}`;
            const existing = inflight.get(key);
            if (existing) return existing;
            const work = this.#fillRange(miss).finally(() => inflight.delete(key));
            inflight.set(key, work);
            return work;
          }),
        );
      }
    }
    throw new DuckDBError("duckdb: too many range fetches for one statement");
  }

  async #fillRange(miss: FileRange): Promise<void> {
    const { file, start } = miss;
    const index = Math.floor(start / file.chunkSize);
    if (file.chunks.has(index)) return;
    // Readahead: the chunk asked for plus one more, so a sequential scan stops
    // asking after the first range instead of after every one. The bytes are
    // stored per chunk — a single blob under one key would make every later
    // lookup of the following chunks miss.
    const from = index * file.chunkSize;
    const to = Math.min((index + 2) * file.chunkSize, file.size);
    const bytes = await file.fetch(from, to);
    for (let offset = 0, at = index; offset < bytes.byteLength; offset += file.chunkSize, at++) {
      file.chunks.set(at, bytes.subarray(offset, Math.min(offset + file.chunkSize, bytes.byteLength)));
    }
  }

  /** The remote URLs a statement mentions, so they can be fetched before it runs. */
  static urlsIn(sql: string): string[] {
    return [...sql.matchAll(/['"](https?:\/\/[^'"\s]+)['"]/g)].map((match) => match[1]!);
  }

  /** Forget a database file, so the next open starts from nothing. */
  forget(path: string): void {
    this.#files.forget(path);
  }

  /**
   * The bytes this host currently holds for a path, or `undefined`.
   *
   * `snapshot` answers for the database this module opened; this answers for
   * any other file in the same filesystem — an attached database, whose writes
   * land in the same map and have to be handed back to whoever owns it.
   */
  image(path: string): Uint8Array | undefined {
    const image = this.#files.images.get(path);
    return image instanceof Uint8Array ? image : undefined;
  }

  /**
   * Tear everything down so a different image can be opened in this instance.
   *
   * The module — and its linear memory — is the expensive part, so a restore
   * keeps it and drops only what describes a database: the connection, the file
   * images and any recorded misses. `restore` then supplies the new image and
   * `open` reads it.
   */
  reset(): void {
    this.close();
    this.#files.images.clear();
    this.#files.misses.length = 0;
    this.#files.primary = null;
  }

  /** Tear the connection down. */
  /**
   * Run a statement on the entry point that may suspend on asynchronous I/O.
   *
   * DuckDB's HTTP client is synchronous, and a Worker has nothing to block on.
   * JSPI suspends the wasm stack instead: the statement continues when the
   * response arrives, and this promise settles when it finishes.
   *
   * Only statements that can reach the network need this. Everything else should
   * use {@link query}, which stays synchronous.
   */
  async queryAsync(sql: string): Promise<Uint8Array> {
    const response = await callSRetAsync(this.#mod, "duckdb_web_query_run_async", ["number", "string"], [
      this.#connection,
      sql,
    ]);
    if (response.status === STATUS_SUCCESS) return copyOut(this.#mod, response);
    if (response.status > STATUS_SUCCESS && response.status < STATUS_RETRY) {
      throw new DuckDBError(readString(this.#mod, response));
    }
    dropResponse(this.#mod);
    throw new DuckDBError(
      response.status === STATUS_RETRY ? "duckdb: query is still running" : `duckdb: status ${response.status}`,
    );
  }

  /**
   * Answer one quack protocol request.
   *
   * Quack's server normally binds a socket. A Worker cannot, so the host carries
   * the bytes: an HTTP request arrives, its body goes here, and the returned
   * bytes are written back. The protocol itself is the extension's — nothing
   * above this line parses it.
   */
  quackHandle(request: Uint8Array, peer: string, token: string): Uint8Array {
    const mod = this.#mod;
    if (!this.#quackServer) {
      this.#quackServer = mod.ccall(
        "duckdb_web_quack_server_create",
        "number",
        ["number", "string"],
        [this.#connection, token],
      ) as number;
      if (!this.#quackServer) {
        const why = mod.ccall("duckdb_web_quack_last_error", "string", [], []) as string;
        throw new DuckDBError(`duckdb: could not start the quack server: ${why || "unknown reason"}`);
      }
    }
    const sizeAt = mod._malloc(4);
    const requestAt = mod._malloc(Math.max(request.byteLength, 1));
    try {
      mod.HEAPU8.set(request, requestAt);
      const responseAt = mod.ccall(
        "duckdb_web_quack_handle",
        "number",
        ["number", "number", "number", "string", "number"],
        [this.#quackServer, requestAt, request.byteLength, peer, sizeAt],
      ) as number;
      if (!responseAt) throw new DuckDBError("duckdb: quack request failed");
      // Read after the call: a growing heap replaces the buffer behind HEAPU8.
      const size = new DataView(mod.HEAPU8.buffer, sizeAt, 4).getUint32(0, true);
      const response = mod.HEAPU8.slice(responseAt, responseAt + size);
      mod.ccall("duckdb_web_quack_free", null, ["number"], [responseAt]);
      return response;
    } finally {
      mod._free(requestAt);
      mod._free(sizeAt);
    }
  }

  close(): void {
    if (!this.#connection) return;
    if (this.#quackServer) {
      this.#mod.ccall("duckdb_web_quack_server_destroy", null, ["number"], [this.#quackServer]);
      this.#quackServer = 0;
    }
    this.#mod.ccall("duckdb_web_disconnect", null, ["number"], [this.#connection]);
    this.#connection = 0;
  }

  #bytes(name: string, args: unknown[]): Uint8Array {
    const types = args.map((arg) => (typeof arg === "number" ? "number" : "string"));
    const response = callSRet(this.#mod, name, types, args);
    if (response.status === STATUS_SUCCESS) return copyOut(this.#mod, response);
    if (response.status > STATUS_SUCCESS && response.status < STATUS_RETRY) {
      throw new DuckDBError(readString(this.#mod, response));
    }
    dropResponse(this.#mod);
    throw new DuckDBError(
      response.status === STATUS_RETRY
        ? "duckdb: query is still running"
        : `duckdb: status ${response.status}`,
    );
  }
}

/**
 * Emscripten's glue reaches into `globalThis.DUCKDB_RUNTIME` for the platform
 * callbacks the C++ side calls. Only `openFile` has to do real work — see
 * {@link Files.open} — because a file that is not opened here cannot be opened
 * at all: there is no emscripten filesystem behind this module. Everything else
 * exists so that a statement reaching for a protocol this host does not serve
 * gets a message naming it, instead of a `TypeError` from inside wasm.
 *
 * The runtime is installed **once per isolate**, not once per module, and it
 * dispatches on the module the glue passes as its first argument. It has to:
 * `globalThis.DUCKDB_RUNTIME` is a single slot, so a runtime closed over one
 * module's filesystem means the *last* module created in an isolate owns the
 * file calls of every earlier one — two graphs in one isolate then write into
 * each other's file map, and both snapshot something they never wrote.
 */
const filesystems = new WeakMap<object, Files>();
let runtimeInstalled = false;

function installRuntime(mod: DuckDBWasmModule, files: Files): void {
  filesystems.set(mod, files);
  if (runtimeInstalled) return;
  runtimeInstalled = true;

  const filesOf = (module: unknown): Files => {
    const found = filesystems.get(module as object);
    if (!found) throw new Error("duckdb: no filesystem is registered for this module");
    return found;
  };
  const unsupported = (what: string) => (module: unknown) => {
    failWith(module as DuckDBWasmModule, `duckdb: ${what} is not available in this host`);
    return 0;
  };

  const runtime: Record<string, (...args: never[]) => unknown> = {
    testPlatformFeature: (_mod: unknown, feature: number) =>
      feature === 1 ? typeof BigInt64Array !== "undefined" : false,
    // Route every unregistered path to `openFile`, which can always answer.
    getDefaultDataProtocol: () => PROTOCOL_NODE_FS,
    openFile: (module: unknown, fileId: number, flags: number) =>
      filesOf(module).open(module as DuckDBWasmModule, fileId, flags),
    readFile: (module: unknown, fileId: number, ptr: number, bytes: number, location: number) =>
      filesOf(module).read(module as DuckDBWasmModule, fileId, ptr, bytes, location),
    writeFile: (module: unknown, fileId: number, ptr: number, bytes: number, location: number) =>
      filesOf(module).write(module as DuckDBWasmModule, fileId, ptr, bytes, location),
    truncateFile: (module: unknown, fileId: number, size: number) => {
      filesOf(module).truncate(module as DuckDBWasmModule, fileId, size);
      return 0;
    },
    getLastFileModificationTime: () => 0,
    progressUpdate: () => {},
    syncFile: () => {},
    closeFile: () => {},
    dropFile: () => {},
    // One flat namespace: the database is the only file anything opens.
    checkDirectory: () => true,
    createDirectory: () => {},
    // DuckDB decides "new database" versus "corrupt database" from this, so it
    // has to tell the truth: a path we hold nothing for does not exist yet.
    checkFile: (module: unknown, ptr: number, len: number) => {
      const name = new TextDecoder().decode(
        (module as DuckDBWasmModule).HEAPU8.subarray(ptr, ptr + len),
      );
      return filesOf(module).images.has(name);
    },
    listDirectoryEntries: () => false,
    // DuckDB globs a path before reading it, even an exact one. Every file this
    // host holds is a flat name, so the answer is "the ones that match", and the
    // C++ collects them through `duckdb_web_fs_glob_add_path`.
    glob: (module: unknown, ptr: number, len: number) => {
      const mod = module as DuckDBWasmModule;
      const pattern = new TextDecoder().decode(mod.HEAPU8.subarray(ptr, ptr + len));
      for (const name of filesOf(module).images.keys()) {
        if (name === pattern || (pattern.includes("*") && name.startsWith(pattern.split("*")[0]!))) {
          mod.ccall("duckdb_web_fs_glob_add_path", null, ["string"], [name]);
        }
      }
      return 0;
    },
    callScalarUDF: unsupported("a scalar UDF"),
    moveFile: unsupported("moving a file"),
    removeFile: (module: unknown, ptr: number, len: number) => {
      const mod = module as DuckDBWasmModule;
      filesOf(module).forget(new TextDecoder().decode(mod.HEAPU8.subarray(ptr, ptr + len)));
    },
    removeDirectory: unsupported("removing a directory"),
  };
  (globalThis as { DUCKDB_RUNTIME?: unknown }).DUCKDB_RUNTIME = runtime;
}

export { PROTOCOL_BUFFER, PROTOCOL_NODE_FS };
