/**
 * The D1 registry: tenants, the graph index, the snapshot archive, control
 * events.
 *
 * A Durable Object namespace cannot be enumerated — you can address an object
 * by name, but nothing lists the names that exist. D1 is that list, and it is
 * *only* a list: authorization and the data itself live in the object, so a
 * stale or lost registry degrades discovery, never access.
 *
 * A graph row is created `pending`, claimed in the object, then flipped to
 * `ready`. That order makes drift visible instead of silent: a `pending` row is
 * a create that did not finish, and the admin `prune` route can see it. The
 * alternative — claim first, insert second — leaves an orphan object nothing
 * can find and a name burned forever.
 */

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tenants (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     key_hash TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS graphs (
     id TEXT PRIMARY KEY,
     tenant_id TEXT NOT NULL,
     name TEXT,
     status TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     token_hash TEXT NOT NULL,
     engine TEXT NOT NULL DEFAULT 'relate'
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS graphs_by_name ON graphs (tenant_id, name)`,
  `CREATE INDEX IF NOT EXISTS graphs_by_tenant ON graphs (tenant_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS snapshots (
     id TEXT PRIMARY KEY,
     graph TEXT NOT NULL,
     tenant_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     bytes INTEGER NOT NULL,
     chunks INTEGER NOT NULL,
     sha256 TEXT NOT NULL,
     r2_key TEXT,
     format TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS snapshots_by_graph ON snapshots (graph, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS snapshot_chunks (
     snapshot TEXT NOT NULL,
     seq INTEGER NOT NULL,
     data BLOB NOT NULL,
     PRIMARY KEY (snapshot, seq)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS audit_events (
     id TEXT PRIMARY KEY,
     at INTEGER NOT NULL,
     tenant_id TEXT NOT NULL,
     graph TEXT,
     kind TEXT NOT NULL,
     detail TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS audit_events_by_tenant ON audit_events (tenant_id, at DESC)`,
];

/** How long control events are kept. */
export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type GraphStatus = "pending" | "ready";

export interface TenantRow {
  id: string;
  name: string;
  key_hash: string;
  created_at: number;
}

export interface GraphRow {
  id: string;
  tenant_id: string;
  name: string | null;
  status: GraphStatus;
  created_at: number;
  token_hash: string;
  /** Which engine the graph was created with; `relate` for anything older. */
  engine: string;
}

export async function ensureSchema(db: D1Database): Promise<void> {
  // `D1.exec` splits its input on newlines rather than semicolons, which
  // shreds formatted DDL. One `prepare` per statement keeps the schema
  // readable in source and correct at the edge.
  for (const statement of SCHEMA) await db.prepare(statement).run();

  // `CREATE TABLE IF NOT EXISTS` cannot tell an old shape from a new one, so a
  // database from before v1 (graphs keyed by name, no tenants) would pass here
  // and fail later with a confusing "no such column". Say what is wrong once,
  // where it is cheap to say.
  const columns = await db.prepare(`PRAGMA table_info(graphs)`).all<{ name: string }>();
  const present = new Set((columns.results ?? []).map((column) => column.name));
  for (const required of ["id", "tenant_id", "status", "token_hash"]) {
    if (!present.has(required)) {
      throw new Error(
        `this database predates durelate v1 (graphs has no ${required} column); ` +
          `v1 is a fresh deploy — destroy the old stack and deploy again`,
      );
    }
  }

  // Additive migrations: a v1 database gains the engine column in place, so a
  // running deployment is not a fresh deploy every time the host learns a new
  // engine. `DEFAULT 'relate'` is what makes the existing rows correct.
  if (!present.has("engine")) {
    await db
      .prepare(`ALTER TABLE graphs ADD COLUMN engine TEXT NOT NULL DEFAULT 'relate'`)
      .run();
  }
  const snapshotColumns = await db.prepare(`PRAGMA table_info(snapshots)`).all<{ name: string }>();
  const snapshotPresent = new Set((snapshotColumns.results ?? []).map((column) => column.name));
  if (!snapshotPresent.has("format")) {
    await db.prepare(`ALTER TABLE snapshots ADD COLUMN format TEXT`).run();
  }
}

// --- tenants ---------------------------------------------------------------

export async function insertTenant(
  db: D1Database,
  tenant: { id: string; name: string; keyHash: string },
): Promise<TenantRow> {
  const row: TenantRow = {
    id: tenant.id,
    name: tenant.name,
    key_hash: tenant.keyHash,
    created_at: Date.now(),
  };
  await db
    .prepare(`INSERT INTO tenants (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)`)
    .bind(row.id, row.name, row.key_hash, row.created_at)
    .run();
  return row;
}

export async function findTenantByKeyHash(
  db: D1Database,
  keyHash: string,
): Promise<TenantRow | null> {
  return await db
    .prepare(`SELECT * FROM tenants WHERE key_hash = ?`)
    .bind(keyHash)
    .first<TenantRow>();
}

export async function getTenant(db: D1Database, id: string): Promise<TenantRow | null> {
  return await db.prepare(`SELECT * FROM tenants WHERE id = ?`).bind(id).first<TenantRow>();
}

export async function listTenants(db: D1Database): Promise<TenantRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM tenants ORDER BY created_at DESC`)
    .all<TenantRow>();
  return results ?? [];
}

export async function deleteTenant(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM tenants WHERE id = ?`).bind(id).run();
  return (result.meta?.changes ?? 0) > 0;
}

// --- graphs ----------------------------------------------------------------

export async function insertGraphPending(
  db: D1Database,
  graph: { id: string; tenantId: string; name?: string; tokenHash: string; engine?: string },
): Promise<GraphRow> {
  const row: GraphRow = {
    id: graph.id,
    tenant_id: graph.tenantId,
    name: graph.name ?? null,
    status: "pending",
    created_at: Date.now(),
    token_hash: graph.tokenHash,
    engine: graph.engine ?? "relate",
  };
  await db
    .prepare(
      `INSERT INTO graphs (id, tenant_id, name, status, created_at, token_hash, engine)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(row.id, row.tenant_id, row.name, row.status, row.created_at, row.token_hash, row.engine)
    .run();
  return row;
}

export async function markGraphReady(db: D1Database, id: string): Promise<void> {
  await db.prepare(`UPDATE graphs SET status = 'ready' WHERE id = ?`).bind(id).run();
}

export async function getGraph(db: D1Database, id: string): Promise<GraphRow | null> {
  return await db.prepare(`SELECT * FROM graphs WHERE id = ?`).bind(id).first<GraphRow>();
}

export async function deleteGraph(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM graphs WHERE id = ?`).bind(id).run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function renameGraph(
  db: D1Database,
  id: string,
  name: string | null,
): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE graphs SET name = ? WHERE id = ?`)
    .bind(name, id)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function listGraphs(
  db: D1Database,
  tenantId: string,
  limit = 100,
): Promise<Array<{ id: string; name: string | null; status: GraphStatus; created_at: number; engine: string }>> {
  const { results } = await db
    .prepare(
      `SELECT id, name, status, created_at, engine FROM graphs
        WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(tenantId, limit)
    .all<{ id: string; name: string | null; status: GraphStatus; created_at: number; engine: string }>();
  return results ?? [];
}

/** Every row, for the admin reconcile routes. */
export async function listAllGraphs(db: D1Database, limit = 1000): Promise<GraphRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM graphs ORDER BY created_at DESC LIMIT ?`)
    .bind(limit)
    .all<GraphRow>();
  return results ?? [];
}

// --- control events --------------------------------------------------------

export type EventKind =
  | "graph.created"
  | "graph.deleted"
  | "graph.pruned"
  | "graph.adopted"
  | "graph.renamed"
  | "snapshot.created"
  | "snapshot.purged"
  | "graph.exported"
  | "graph.imported"
  | "graph.checkpointed"
  | "graph.wiped"
  | "token.minted"
  | "token.revoked"
  | "tenant.created";

export async function recordEvent(
  db: D1Database,
  event: { tenantId: string; graph?: string; kind: EventKind; detail?: unknown },
): Promise<void> {
  const at = Date.now();
  await db
    .prepare(
      `INSERT INTO audit_events (id, at, tenant_id, graph, kind, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      at,
      event.tenantId,
      event.graph ?? null,
      event.kind,
      event.detail === undefined ? null : JSON.stringify(event.detail),
    )
    .run();
  // Opportunistic retention: no cron, no extra binding — the write that adds a
  // row is the write that can afford to drop the expired ones.
  await db
    .prepare(`DELETE FROM audit_events WHERE at < ?`)
    .bind(at - EVENT_RETENTION_MS)
    .run();
}

export async function listEvents(
  db: D1Database,
  tenantId: string,
  options: { graph?: string; limit?: number } = {},
): Promise<Array<{ at: number; graph: string | null; kind: string; detail: unknown }>> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const { results } = await (
    options.graph
      ? db
          .prepare(
            `SELECT at, graph, kind, detail FROM audit_events
              WHERE tenant_id = ? AND graph = ? ORDER BY at DESC LIMIT ?`,
          )
          .bind(tenantId, options.graph, limit)
      : db
          .prepare(
            `SELECT at, graph, kind, detail FROM audit_events
              WHERE tenant_id = ? ORDER BY at DESC LIMIT ?`,
          )
          .bind(tenantId, limit)
  ).all<{ at: number; graph: string | null; kind: string; detail: string | null }>();
  return (results ?? []).map((row) => ({
    at: Number(row.at),
    graph: row.graph,
    kind: row.kind,
    detail: row.detail === null ? null : (JSON.parse(row.detail) as unknown),
  }));
}
