/**
 * The D1 graph index.
 *
 * A Durable Object namespace cannot be enumerated — you can address an object
 * by name, but nothing lists the names that exist. D1 is that list. It is
 * deliberately *only* an index: authorization and the data itself live in the
 * object, so a stale or lost index degrades discovery, never access.
 */

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS graphs (
     name TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL,
     token_hash TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS snapshots (
     id TEXT PRIMARY KEY,
     graph TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     bytes INTEGER NOT NULL,
     chunks INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     r2_key TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS snapshots_by_graph ON snapshots (graph, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS snapshot_chunks (
     snapshot TEXT NOT NULL,
     seq INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (snapshot, seq)
   ) WITHOUT ROWID`,
];

export interface GraphRow {
  name: string;
  created_at: number;
  token_hash: string;
}

export async function ensureSchema(db: D1Database): Promise<void> {
  // `D1.exec` splits its input on newlines rather than semicolons, which
  // shreds formatted DDL. One `prepare` per statement keeps the schema
  // readable in source and correct at the edge.
  for (const statement of SCHEMA) await db.prepare(statement).run();
}

export async function insertGraph(
  db: D1Database,
  name: string,
  tokenHash: string,
): Promise<void> {
  await db
    .prepare(`INSERT INTO graphs (name, created_at, token_hash) VALUES (?, ?, ?)`)
    .bind(name, Date.now(), tokenHash)
    .run();
}

export async function deleteGraph(db: D1Database, name: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM graphs WHERE name = ?`).bind(name).run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function graphExists(db: D1Database, name: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS ok FROM graphs WHERE name = ?`).bind(name).first();
  return row !== null;
}

export async function listGraphs(
  db: D1Database,
  limit = 100,
): Promise<Array<{ name: string; created_at: number }>> {
  const { results } = await db
    .prepare(`SELECT name, created_at FROM graphs ORDER BY created_at DESC LIMIT ?`)
    .bind(limit)
    .all<{ name: string; created_at: number }>();
  return results ?? [];
}
