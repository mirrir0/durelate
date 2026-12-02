/**
 * Snapshot archive: D1 is the source of truth, R2 is the bulk mirror.
 *
 * Bodies are chunked because neither D1 rows nor R2 puts want one enormous
 * value, and a chunked body lets a restore stream without materialising the
 * whole image twice. Reads prefer D1 and fall back to R2, so an evicted or
 * re-created D1 database still leaves the archive recoverable.
 */

const CHUNK = 256 * 1024;

export interface SnapshotRecord {
  id: string;
  graph: string;
  created_at: number;
  bytes: number;
  chunks: number;
  sha256: string;
  r2_key: string | null;
}

export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

export async function saveSnapshot(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  graph: string,
  bytes: Uint8Array,
): Promise<SnapshotRecord> {
  const id = crypto.randomUUID();
  const digest = await sha256Hex(bytes);
  const r2Key = `snapshots/${graph}/${id}.drel`;

  // R2 first: if it fails, nothing points at a half-written archive.
  await env.SNAPSHOTS.put(r2Key, bytes as unknown as ArrayBuffer);

  const chunkCount = Math.max(1, Math.ceil(bytes.length / CHUNK));
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO snapshots (id, graph, created_at, bytes, chunks, sha256, r2_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, graph, Date.now(), bytes.length, chunkCount, digest, r2Key),
  ];
  for (let seq = 0; seq < chunkCount; seq++) {
    const slice = bytes.subarray(seq * CHUNK, Math.min((seq + 1) * CHUNK, bytes.length));
    statements.push(
      env.DB.prepare(
        `INSERT INTO snapshot_chunks (snapshot, seq, data) VALUES (?, ?, ?)`,
      ).bind(id, seq, slice as unknown as ArrayBuffer),
    );
  }
  await env.DB.batch(statements);

  return {
    id,
    graph,
    created_at: Date.now(),
    bytes: bytes.length,
    chunks: chunkCount,
    sha256: digest,
    r2_key: r2Key,
  };
}

export async function loadSnapshot(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  id: string,
): Promise<{ record: SnapshotRecord; bytes: Uint8Array } | null> {
  const record = await env.DB.prepare(`SELECT * FROM snapshots WHERE id = ?`)
    .bind(id)
    .first<SnapshotRecord>();
  if (!record) return null;

  const { results } = await env.DB.prepare(
    `SELECT seq, data FROM snapshot_chunks WHERE snapshot = ? ORDER BY seq`,
  )
    .bind(id)
    .all<{ seq: number; data: ArrayBuffer }>();

  if (results && results.length === record.chunks) {
    const out = new Uint8Array(record.bytes);
    let at = 0;
    for (const row of results) {
      const chunk = new Uint8Array(row.data);
      out.set(chunk, at);
      at += chunk.length;
    }
    return { record, bytes: out };
  }

  // D1 lost the body; the mirror is the fallback.
  if (record.r2_key) {
    const object = await env.SNAPSHOTS.get(record.r2_key);
    if (object) return { record, bytes: new Uint8Array(await object.arrayBuffer()) };
  }
  return null;
}

export async function listSnapshots(
  env: { DB: D1Database },
  graph: string,
  limit = 50,
): Promise<SnapshotRecord[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, graph, created_at, bytes, chunks, sha256, r2_key
       FROM snapshots WHERE graph = ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(graph, limit)
    .all<SnapshotRecord>();
  return results ?? [];
}
