/**
 * Snapshot archive: D1 is the source of truth, R2 is the bulk mirror.
 *
 * Bodies are chunked because neither D1 rows nor R2 puts want one enormous
 * value, and a chunked body lets a restore stream without materialising the
 * whole image twice. Reads prefer D1 and fall back to R2, so an evicted or
 * re-created D1 database still leaves the archive recoverable.
 *
 * Every snapshot carries a `kind`:
 *
 *   manual      an explicit `POST /graphs/:id/export`
 *   pre-import  the image taken automatically before a restore
 *   pre-delete  the image taken automatically before a destroy
 *
 * The pre-images are what make import and delete reversible: both are one
 * mistaken curl from data loss, and a snapshot is cheaper than an apology.
 * They are purgeable — `DELETE /graphs/:id/snapshots/:sid` — and expire after
 * the retention window.
 */

import { newSnapshotId } from "./ids.ts";

const CHUNK = 256 * 1024;

/** How long a pre-image is kept before the opportunistic sweep drops it. */
export const PRE_IMAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type SnapshotKind = "manual" | "pre-import" | "pre-delete";

export interface SnapshotRecord {
  id: string;
  graph: string;
  tenant_id: string;
  kind: SnapshotKind;
  created_at: number;
  bytes: number;
  chunks: number;
  sha256: string;
  r2_key: string | null;
  /** The engine's snapshot format tag (`DRLI1`, `SQLITE1`). */
  format: string | null;
}

export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

export async function saveSnapshot(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  snapshot: { graph: string; tenantId: string; kind: SnapshotKind; format?: string },
  bytes: Uint8Array,
): Promise<SnapshotRecord> {
  const id = newSnapshotId();
  const createdAt = Date.now();
  const digest = await sha256Hex(bytes);
  const r2Key = `snapshots/${snapshot.graph}/${id}.drel`;

  // R2 first: if it fails, nothing points at a half-written archive.
  await env.SNAPSHOTS.put(r2Key, bytes as unknown as ArrayBuffer);

  const chunkCount = Math.max(1, Math.ceil(bytes.length / CHUNK));
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO snapshots (id, graph, tenant_id, kind, created_at, bytes, chunks, sha256, r2_key, format)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      id,
      snapshot.graph,
      snapshot.tenantId,
      snapshot.kind,
      createdAt,
      bytes.length,
      chunkCount,
      digest,
      r2Key,
      snapshot.format ?? null,
    ),
  ];
  for (let seq = 0; seq < chunkCount; seq++) {
    const slice = bytes.subarray(seq * CHUNK, Math.min((seq + 1) * CHUNK, bytes.length));
    statements.push(
      env.DB.prepare(`INSERT INTO snapshot_chunks (snapshot, seq, data) VALUES (?, ?, ?)`).bind(
        id,
        seq,
        slice as unknown as ArrayBuffer,
      ),
    );
  }
  await env.DB.batch(statements);

  return {
    id,
    graph: snapshot.graph,
    tenant_id: snapshot.tenantId,
    kind: snapshot.kind,
    created_at: createdAt,
    bytes: bytes.length,
    chunks: chunkCount,
    sha256: digest,
    r2_key: r2Key,
    format: snapshot.format ?? null,
  };
}

/** The snapshot's row, without its body. */
export async function findSnapshot(
  env: { DB: D1Database },
  id: string,
): Promise<SnapshotRecord | null> {
  return await env.DB.prepare(`SELECT * FROM snapshots WHERE id = ?`).bind(id).first<SnapshotRecord>();
}

export async function loadSnapshot(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  id: string,
): Promise<{ record: SnapshotRecord; bytes: Uint8Array } | null> {
  const record = await findSnapshot(env, id);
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
    `SELECT id, graph, tenant_id, kind, created_at, bytes, chunks, sha256, r2_key, format
       FROM snapshots WHERE graph = ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(graph, limit)
    .all<SnapshotRecord>();
  return results ?? [];
}

/** Drop a snapshot's body and its row. The R2 object goes too, best effort. */
export async function purgeSnapshot(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  id: string,
): Promise<boolean> {
  const record = await findSnapshot(env, id);
  if (!record) return false;
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM snapshot_chunks WHERE snapshot = ?`).bind(id),
    env.DB.prepare(`DELETE FROM snapshots WHERE id = ?`).bind(id),
  ]);
  if (record.r2_key) await env.SNAPSHOTS.delete(record.r2_key).catch(() => undefined);
  return true;
}

/**
 * Drop pre-images past the retention window. Called on the write path that
 * creates a new one, so no cron is needed and a quiet deployment does nothing.
 */
export async function prunePreImages(
  env: { DB: D1Database; SNAPSHOTS: R2Bucket },
  graph: string,
  now = Date.now(),
): Promise<number> {
  const cutoff = now - PRE_IMAGE_RETENTION_MS;
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM snapshots
      WHERE graph = ? AND kind <> 'manual' AND created_at < ?`,
  )
    .bind(graph, cutoff)
    .all<{ id: string; r2_key: string | null }>();
  let purged = 0;
  for (const row of results ?? []) {
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM snapshot_chunks WHERE snapshot = ?`).bind(row.id),
      env.DB.prepare(`DELETE FROM snapshots WHERE id = ?`).bind(row.id),
    ]);
    if (row.r2_key) await env.SNAPSHOTS.delete(row.r2_key).catch(() => undefined);
    purged += 1;
  }
  return purged;
}
