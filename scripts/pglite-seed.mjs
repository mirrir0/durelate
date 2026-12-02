/**
 * Build the blank PostgreSQL cluster PGlite starts from.
 *
 * A Worker cannot run `initdb`: it execs `/pglite/bin/postgres -V` to check the
 * version, and there is no process to exec. So the cluster is initialised here,
 * in Node, at build time — and the runtime restores it from this image.
 *
 * The image is `PGFS1`, the same one `serializeCluster` produces: a JSON header
 * per file followed by exactly its bytes. PGlite dumps a gzipped tar; this
 * converts it, because inflating a tarball inside the object would cost more
 * memory than the object has.
 *
 * The dump is taken with the *stock* PGlite module, which is fine: a data
 * directory is a file format, not a build artifact. The runtime module differs
 * only in its initial memory (64 MiB, so a Durable Object can hold it).
 */
import { writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { EmscriptenBuiltinFilesystem } from "@electric-sql/pglite/basefs";

const MAGIC = "PGFS1\n";

/** ustar: 512-byte headers, name/size/typeflag, 512-byte padding. */
function* entries(tar) {
  let at = 0;
  let longName = null;
  while (at + 512 <= tar.length) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;

    const decoder = new TextDecoder();
    const field = (start, length) =>
      decoder.decode(header.subarray(start, start + length)).replace(/\0.*$/s, "");
    const name = field(0, 100);
    const prefix = field(345, 155);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const mode = Number.parseInt(field(100, 8).trim() || "0", 8);
    const typeflag = String.fromCharCode(header[156] || 0x30);

    const dataAt = at + 512;
    const data = tar.subarray(dataAt, dataAt + size);
    at = dataAt + Math.ceil(size / 512) * 512;

    if (typeflag === "L") {
      longName = new TextDecoder().decode(data).replace(/\0.*$/s, "");
      continue;
    }

    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = null;
    if (typeflag === "5") {
      yield { path, mode: mode | 0o040000, size: 0, data: null };
    } else if (typeflag === "0" || typeflag === "\0") {
      yield { path, mode: mode | 0o100000, size: data.length, data };
    }
  }
}

const fs = new EmscriptenBuiltinFilesystem();
let image;

fs.closeFs = async () => {
  // `closeFs` runs after PostgreSQL's shutdown checkpoint, which is the only
  // moment the data directory is consistent on disk.
  const tar = await fs.dumpTar("pgdata", "gzip");
  const gz = new Uint8Array(await tar.arrayBuffer());
  const raw = new Uint8Array(await new Response(
    new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer());

  const parts = [Buffer.from(MAGIC)];
  for (const entry of entries(raw)) {
    // The mount root is the data directory, so `/pgdata/x` becomes `/x`.
    const path = entry.path.replace(/^pgdata/, "");
    if (path === "") continue;
    parts.push(
      Buffer.from(JSON.stringify({ path, mode: entry.mode, size: entry.size }) + "\n"),
    );
    if (entry.data) parts.push(Buffer.from(entry.data));
  }
  image = Buffer.concat(parts);
};

const db = await PGlite.create({ fs });
await db.close();

if (!image) throw new Error("seed cluster was not dumped");

// Named `.data` because the bundler's binary rule is keyed on the extension.
// Gzipped: a blank cluster is ~40 MB of pages and ~4.5 MB compressed, and the
// Worker bundle limit is measured on the compressed upload.
const gz = new Uint8Array(await new Response(
  new Blob([image]).stream().pipeThrough(new CompressionStream("gzip")),
).arrayBuffer());
const out = new URL("../src/pglite-wasm/seed.data", import.meta.url);
await writeFile(out, gz);
console.log(`wrote seed.data (${gz.length} bytes gzipped, from ${image.length} bytes)`);
