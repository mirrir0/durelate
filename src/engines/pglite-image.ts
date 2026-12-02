/**
 * A Postgres cluster as a stream of files.
 *
 * PGlite's own `dumpDataDir`/`loadDataDir` build the whole tarball in memory
 * before touching the filesystem. In a Durable Object that is the difference
 * between working and not: a blank cluster is ~40 MB of files, the wasm module
 * asks for 64 MiB, and the object's ceiling is 128 MB. Loading a tarball means
 * holding the compressed bytes, the inflated tar and every file's contents at
 * once — and the object is reset.
 *
 * So the snapshot is written and read one chunk at a time, straight through the
 * filesystem, and never exists as a whole anywhere but the returned array:
 *
 *   PGFS1\n
 *   {"path":"/PG_VERSION","mode":33188,"size":3}\n
 *   <3 bytes>
 *   {"path":"/base/1/1259","mode":33188,"size":8192}\n
 *   <8192 bytes>
 *
 * The header is one JSON object per line, immediately followed by exactly
 * `size` bytes. Paths cannot contain a newline, and sizes are exact, so no
 * escaping or framing is needed.
 */

import type { SqliteFilesystem } from "./pglite-fs.ts";

const MAGIC = "PGFS1\n";
const CHUNK = 8192;

interface FileHeader {
  path: string;
  mode: number;
  size: number;
}

/** Gzip, with the platform's own codec. */
export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Gunzip. The image is stored compressed: a blank cluster is ~40 MB of pages
 *  and about 4.5 MB of gzip, and the bundle limit cares about the latter. */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Every file in the cluster, with its contents, in one buffer. */
export function serializeCluster(fs: SqliteFilesystem): Uint8Array {
  const parts: Uint8Array[] = [new TextEncoder().encode(MAGIC)];
  const encoder = new TextEncoder();
  const buffer = new Uint8Array(CHUNK);

  for (const file of fs.listFiles()) {
    // A zero-length entry is still an entry: directories and the empty files
    // Postgres expects to exist carry no bytes but must survive the round trip.
    parts.push(encoder.encode(`${JSON.stringify({ path: file.path, mode: file.mode, size: file.size })}\n`));
    if (file.size === 0) continue;

    const fd = fs.open(file.path, "r");
    try {
      let position = 0;
      while (position < file.size) {
        const read = fs.read(fd, buffer, 0, Math.min(CHUNK, file.size - position), position);
        if (read <= 0) break;
        parts.push(buffer.slice(0, read));
        position += read;
      }
    } finally {
      fs.close(fd);
    }
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const image = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    image.set(part, at);
    at += part.length;
  }
  return image;
}

/** Read a PGFS1 stream into the filesystem, one record at a time. */
export async function restoreFromStream(
  fs: SqliteFilesystem,
  stream: ReadableStream<Uint8Array>,
): Promise<void> {
  const reader = stream.getReader();
  let pending = new Uint8Array(0);

  const take = async (count: number): Promise<Uint8Array> => {
    while (pending.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      const merged = new Uint8Array(pending.length + value.length);
      merged.set(pending);
      merged.set(value, pending.length);
      pending = merged;
    }
    const slice = pending.subarray(0, Math.min(count, pending.length));
    pending = pending.subarray(slice.length);
    return slice;
  };

  const magic = new TextDecoder().decode(await take(MAGIC.length));
  if (magic !== MAGIC) throw new Error(`unsupported cluster image (expected ${MAGIC.trim()})`);

  fs.clear();
  const decoder = new TextDecoder();

  for (;;) {
    // A header is a line; read one byte at a time from the buffered remainder
    // rather than guessing how much to pull.
    const line: number[] = [];
    for (;;) {
      const [byte] = await take(1);
      if (byte === undefined) return;
      if (byte === 0x0a) break;
      line.push(byte);
    }
    if (line.length === 0) continue;

    const header = JSON.parse(decoder.decode(new Uint8Array(line))) as FileHeader;
    const size = Math.max(0, header.size);
    const fd = fs.open(header.path, "w", header.mode);
    try {
      let written = 0;
      while (written < size) {
        const chunk = await take(Math.min(CHUNK, size - written));
        if (chunk.length === 0) break;
        fs.write(fd, chunk, 0, chunk.length, written);
        written += chunk.length;
      }
    } finally {
      fs.close(fd);
    }
  }
}

/**
 * Replace the cluster with an image.
 *
 * The filesystem is cleared first: a restore *replaces*, and a leftover file
 * from the previous cluster would be read as part of the new one.
 */
export async function restoreCluster(fs: SqliteFilesystem, image: Uint8Array): Promise<void> {
  await restoreFromStream(fs, new Blob([image as unknown as ArrayBuffer]).stream());
}
