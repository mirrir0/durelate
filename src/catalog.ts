/**
 * Read the OPFS slot pool's catalog out of Durable Object SQLite.
 *
 * The catalog is the authority on which slots are live. Everything else —
 * `graph.json`, `manifest.json`, `wal/*.log`, `.relate/schema/schema.cypher` —
 * is reached through it.
 *
 * This matters for two reasons, both learned the hard way:
 *
 * 1. **Freed slots keep their bytes.** The VFS frees a slot by dropping its
 *    catalog entry and pushing the id onto the freelist; it does not truncate
 *    the slot. So a store's *allocated* bytes never shrink, even after a
 *    checkpoint folds a 270 KB WAL down to 8 bytes.
 * 2. **Exports should not carry dead bytes.** Summing `relate_files.len` over
 *    every slot reports orphans as live, and copying them into a snapshot
 *    archive bloats every image.
 *
 * Format (surfaces/relate-wasm/src/opfs/catalog.rs, `encode_catalog`):
 *
 *   "MDBOPF01"        magic
 *   u32               version (1)
 *   u32               entry count
 *   per entry: u32 slot id, u32 path length, path bytes
 *   u32               crc32 of everything above
 */

import type { SqlStorage } from "./opfs-shim.ts";

const MAGIC = "MDBOPF01";
const HEADER = MAGIC.length + 8;

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`durelate: unexpected catalog type ${typeof value}`);
};

export interface Catalog {
  /** Virtual path → pool slot index, exactly as the engine published it. */
  entries: Map<string, number>;
  /**
   * The `relate_files` ids the store actually uses.
   *
   * The catalog's slot numbers index the OPFS pool (`0..63` → `slot-00..63`),
   * which is *not* the same numbering as our SQLite rows. Resolving through the
   * physical path is the only honest mapping — assuming the two integers mean
   * the same thing silently drops every file, which is exactly what it did.
   */
  live: Set<number>;
}

/** The physical file a pool slot index lives in (see `js/opfs.js`). */
const slotPath = (graph: string, index: number) =>
  `relate/${graph}/slot-${String(index).padStart(2, "0")}`;

/** Locate the catalog row for a graph by its path suffix. */
function catalogRow(sql: SqlStorage, graph: string): { id: number; len: number } | undefined {
  return sql
    .exec(`SELECT id, len FROM relate_files WHERE path = ?`, `relate/${graph}/catalog`)
    .toArray()[0] as { id: number; len: number } | undefined;
}

function readSlot(sql: SqlStorage, id: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let at = 0;
  const rows = sql
    .exec(`SELECT seq, data FROM relate_chunks WHERE file = ? ORDER BY seq`, id)
    .toArray() as Array<{ seq: number; data: unknown }>;
  for (const row of rows) {
    const chunk = asBytes(row.data);
    out.set(chunk.subarray(0, Math.min(chunk.length, out.length - at)), at);
    at += chunk.length;
    if (at >= out.length) break;
  }
  return out;
}

/**
 * Parse a graph's catalog. Returns `undefined` when the store has never been
 * opened (no catalog row), which is not an error — it is an empty graph.
 */
export function readCatalog(
  sql: SqlStorage,
  graph: string,
  options: { strict?: boolean } = {},
): Catalog | undefined {
  const row = catalogRow(sql, graph);
  if (!row || row.len === 0) return undefined;
  if (row.len < HEADER) throw new Error("durelate: corrupt catalog (too short)");

  const bytes = readSlot(sql, row.id, row.len);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (magic !== MAGIC) throw new Error(`durelate: corrupt catalog (magic ${JSON.stringify(magic)})`);

  let at = MAGIC.length + 4; // skip magic and version
  const count = view.getUint32(at, true);
  at += 4;

  const fileIds = new Map<string, number>();
  for (const file of sql.exec(`SELECT id, path FROM relate_files`).toArray() as Array<{
    id: number;
    path: string;
  }>) {
    fileIds.set(file.path, Number(file.id));
  }

  const entries = new Map<string, number>();
  const live = new Set<number>([Number(row.id)]);
  for (let i = 0; i < count; i++) {
    if (at + 8 > bytes.length) throw new Error("durelate: corrupt catalog (truncated entry)");
    const slot = view.getUint32(at, true);
    const pathLength = view.getUint32(at + 4, true);
    at += 8;
    if (at + pathLength > bytes.length) {
      throw new Error("durelate: corrupt catalog (truncated path)");
    }
    const path = new TextDecoder().decode(bytes.subarray(at, at + pathLength));
    at += pathLength;
    entries.set(path, slot);
    const id = fileIds.get(slotPath(graph, slot));
    if (id !== undefined) {
      live.add(id);
    } else if (options.strict) {
      // A catalog entry whose slot file we cannot find means this module's
      // model of the pool layout is wrong. Refuse rather than guess: guessing
      // is how an earlier version truncated a live WAL and destroyed a graph.
      throw new Error(
        `durelate: catalog entry ${path} names slot ${slot}, which maps to no file`,
      );
    }
  }
  return { entries, live };
}

/** Every slot id a store currently references. Empty when the store is new. */
export function liveSlots(sql: SqlStorage, graph: string): Set<number> {
  return readCatalog(sql, graph)?.live ?? new Set();
}

/**
 * Truncate slots the catalog no longer names, so a fold actually reclaims
 * space instead of leaving it stranded.
 *
 * Safe because the catalog is the single source of truth: the engine rebuilds
 * its freelist at open from "ids not in the catalog", and a later allocation
 * truncates before writing. Reclaiming here cannot hide data the engine can
 * still reach.
 */
export function reclaim(sql: SqlStorage, graph: string): { slots: number; bytes: number } {
  let catalog: Catalog | undefined;
  try {
    catalog = readCatalog(sql, graph, { strict: true });
  } catch {
    // The catalog did not resolve cleanly. Touching nothing is always safe;
    // the bytes are wasted until the next successful fold.
    return { slots: 0, bytes: 0 };
  }
  if (!catalog) return { slots: 0, bytes: 0 };

  // A real store always has a snapshot and a WAL. Without both, the parse is
  // suspect and the reclaim is refused.
  if (!catalog.entries.has("graph.json") || ![...catalog.entries.keys()].some((p) => p.startsWith("wal/"))) {
    return { slots: 0, bytes: 0 };
  }

  const all = sql.exec(`SELECT id, len FROM relate_files`).toArray() as Array<{
    id: number;
    len: number;
  }>;
  let slots = 0;
  let bytes = 0;
  for (const file of all) {
    if (catalog.live.has(Number(file.id))) continue;
    bytes += Number(file.len);
    slots += 1;
    sql.exec(`DELETE FROM relate_chunks WHERE file = ?`, file.id);
    sql.exec(`UPDATE relate_files SET len = 0 WHERE id = ?`, file.id);
  }
  return { slots, bytes };
}
