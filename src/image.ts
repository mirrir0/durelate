/**
 * Store images: a graph's entire durable state as one byte string.
 *
 * A Durable Object's Relate store *is* two SQLite tables (see
 * {@link ./opfs-shim.ts}), so an image is just those rows serialized. That
 * makes export a read and import a write — no engine hooks, no Rust, and the
 * round trip is byte-exact because it is the same representation the engine
 * already reads.
 *
 * Layout (little-endian):
 *
 *   "DRLI1"                      magic
 *   u8                           version
 *   u32                          file count
 *   per file:
 *     u32, bytes                 path (UTF-8)
 *     u64                        logical length
 *     u32                        chunk count
 *     per chunk: u32 seq, u32 len, bytes
 */

import { liveSlots } from "./catalog.ts";
import type { SqlStorage } from "./opfs-shim.ts";

export const IMAGE_MAGIC = "DRLI1";
export const IMAGE_VERSION = 1;

export interface StoreImage {
  bytes: Uint8Array;
  files: number;
  chunks: number;
}

class Writer {
  #buf = new Uint8Array(1 << 16);
  #len = 0;

  #ensure(extra: number) {
    if (this.#len + extra <= this.#buf.length) return;
    let size = this.#buf.length * 2;
    while (size < this.#len + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.#buf.subarray(0, this.#len));
    this.#buf = next;
  }

  u8(value: number) {
    this.#ensure(1);
    this.#buf[this.#len++] = value;
  }

  u32(value: number) {
    this.#ensure(4);
    new DataView(this.#buf.buffer, this.#buf.byteOffset + this.#len, 4).setUint32(0, value, true);
    this.#len += 4;
  }

  u64(value: number) {
    this.#ensure(8);
    new DataView(this.#buf.buffer, this.#buf.byteOffset + this.#len, 8).setBigUint64(
      0,
      BigInt(value),
      true,
    );
    this.#len += 8;
  }

  raw(bytes: Uint8Array) {
    this.#ensure(bytes.length);
    this.#buf.set(bytes, this.#len);
    this.#len += bytes.length;
  }

  finish(): Uint8Array {
    return this.#buf.subarray(0, this.#len);
  }
}

class Reader {
  #view: DataView;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get done() {
    return this.#at >= this.#view.byteLength;
  }

  u8() {
    return this.#view.getUint8(this.#at++);
  }

  u32() {
    const value = this.#view.getUint32(this.#at, true);
    this.#at += 4;
    return value;
  }

  u64() {
    const value = this.#view.getBigUint64(this.#at, true);
    this.#at += 8;
    return Number(value);
  }

  raw(length: number) {
    const slice = new Uint8Array(
      this.#view.buffer,
      this.#view.byteOffset + this.#at,
      length,
    );
    this.#at += length;
    return slice;
  }
}

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`durelate: unexpected chunk type ${typeof value}`);
};

/**
 * Serialize a graph's durable state. Safe at any statement boundary: every
 * engine write is already a committed SQL statement.
 *
 * Only slots the catalog names are included. A freed slot keeps its bytes —
 * the VFS drops the catalog entry and stops there — so copying every row
 * would carry dead weight into the archive. On restore the engine rebuilds
 * its freelist from "ids not in the catalog", so omitted slots are simply
 * free.
 */
export function exportImage(sql: SqlStorage, graph: string): StoreImage {
  const live = liveSlots(sql, graph);
  const files = (
    sql.exec(`SELECT id, path, len FROM relate_files ORDER BY id`).toArray() as Array<{
      id: number;
      path: string;
      len: number;
    }>
  ).filter((file) => live.has(Number(file.id)));

  const out = new Writer();
  for (const char of IMAGE_MAGIC) out.u8(char.charCodeAt(0));
  out.u8(IMAGE_VERSION);
  out.u32(files.length);

  let chunks = 0;
  const encoder = new TextEncoder();
  for (const file of files) {
    const path = encoder.encode(file.path);
    out.u32(path.length);
    out.raw(path);
    out.u64(Number(file.len));

    const rows = sql
      .exec(`SELECT seq, data FROM relate_chunks WHERE file = ? ORDER BY seq`, file.id)
      .toArray() as Array<{ seq: number; data: unknown }>;
    out.u32(rows.length);
    for (const row of rows) {
      const data = asBytes(row.data);
      out.u32(Number(row.seq));
      out.u32(data.length);
      out.raw(data);
      chunks++;
    }
  }

  return { bytes: out.finish(), files: files.length, chunks };
}

/**
 * Replace a graph's durable state with an image. The caller must have
 * dropped the open engine first — writing under a live engine would let it
 * overwrite the restored chunks.
 */
export function importImage(sql: SqlStorage, bytes: Uint8Array, transactionSync: <T>(fn: () => T) => T): void {
  const reader = new Reader(bytes);
  const magic = String.fromCharCode(...Array.from(reader.raw(IMAGE_MAGIC.length)));
  if (magic !== IMAGE_MAGIC) {
    throw new Error(`durelate: not a store image (magic ${JSON.stringify(magic)})`);
  }
  const version = reader.u8();
  if (version !== IMAGE_VERSION) {
    throw new Error(`durelate: unsupported image version ${version}`);
  }

  const decoder = new TextDecoder();
  const fileCount = reader.u32();

  transactionSync(() => {
    sql.exec(`DELETE FROM relate_chunks`);
    sql.exec(`DELETE FROM relate_files`);
    for (let i = 0; i < fileCount; i++) {
      const pathLen = reader.u32();
      const path = decoder.decode(reader.raw(pathLen));
      const len = reader.u64();
      sql.exec(`INSERT INTO relate_files (path, len) VALUES (?, ?)`, path, len);
      const file = (
        sql.exec(`SELECT id FROM relate_files WHERE path = ?`, path).toArray()[0] as
          | { id: number }
          | undefined
      )?.id;
      if (file === undefined) throw new Error(`durelate: could not restore ${path}`);

      const chunkCount = reader.u32();
      for (let c = 0; c < chunkCount; c++) {
        const seq = reader.u32();
        const chunkLen = reader.u32();
        const data = reader.raw(chunkLen);
        sql.exec(
          `INSERT OR REPLACE INTO relate_chunks (file, seq, data) VALUES (?, ?, ?)`,
          file,
          seq,
          new Uint8Array(data),
        );
      }
    }
  });
}
