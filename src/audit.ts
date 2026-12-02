/**
 * The audit trail: what ran, as whom, how it ended — never the values.
 *
 * Waddling's promise is "denied by default, audited by identity". For a graph
 * that means every statement leaves a row naming the principal, the mode, the
 * statement's head and a hash of the whole call. It does *not* mean the
 * parameters: those are where an agent puts the emails, ids and tokens the
 * product exists to protect, so they are hashed and dropped, never stored.
 *
 * The ring lives in the graph's own SQLite — the same file the engine writes —
 * because a Durable Object has no other cheap durable list. It is a ring: the
 * write path trims to the newest `AUDIT_RING` rows, so the storage cost is
 * bounded and known. Control-plane events (export, import, delete, checkpoint,
 * token minted) go to D1 instead, where they outlive a graph.
 */

import type { SqlStorage } from "./opfs-shim.ts";

/** How many query entries one graph keeps. */
export const AUDIT_RING = 1000;

/** How much of the statement the ring keeps, in characters. */
export const STATEMENT_HEAD = 256;

export const AUDIT_SQL = `CREATE TABLE IF NOT EXISTS durelate_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  principal TEXT NOT NULL,
  mode TEXT NOT NULL,
  statement TEXT NOT NULL,
  hash TEXT NOT NULL,
  rows INTEGER NOT NULL,
  elapsed_ms REAL NOT NULL,
  code TEXT
)`;

export interface AuditEntry {
  seq: number;
  at: number;
  /** The owner, or the data token's id (`dk_<id>`). */
  principal: string;
  mode: "read" | "read_write";
  /** The statement's head, whitespace-collapsed. */
  statement: string;
  /** sha256 of the statement and its canonical parameters. */
  hash: string;
  rows: number;
  elapsed_ms: number;
  /** The engine's error code, or null on success. */
  code: string | null;
}

/** Collapse whitespace and cut to the ring's budget. */
export function statementHead(statement: string): string {
  const collapsed = statement.replace(/\s+/g, " ").trim();
  return collapsed.length <= STATEMENT_HEAD ? collapsed : `${collapsed.slice(0, STATEMENT_HEAD)}…`;
}

/** A stable JSON rendering: object keys sorted, so equal params hash equally. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
}

/** sha256 over the statement and its parameters — correlation without content. */
export async function statementHash(
  statement: string,
  parameters: Record<string, unknown> | undefined,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${statement}\u0000${canonical(parameters ?? {})}`),
  );
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AuditInput {
  principal: string;
  mode: "read" | "read_write";
  statement: string;
  hash: string;
  rows: number;
  elapsedMs: number;
  code: string | null;
}

/** Append one entry and trim the ring. Synchronous, like every storage call. */
export function recordAudit(sql: SqlStorage, entry: AuditInput): void {
  sql.exec(
    `INSERT INTO durelate_audit (at, principal, mode, statement, hash, rows, elapsed_ms, code)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    Date.now(),
    entry.principal,
    entry.mode,
    entry.statement,
    entry.hash,
    entry.rows,
    entry.elapsedMs,
    entry.code,
  );
  sql.exec(
    `DELETE FROM durelate_audit
      WHERE seq <= (SELECT MAX(seq) FROM durelate_audit) - ?`,
    AUDIT_RING,
  );
}

export interface AuditQuery {
  since?: number;
  limit?: number;
}

/** The newest entries first, optionally only those after `since`. */
export function readAudit(sql: SqlStorage, query: AuditQuery = {}): AuditEntry[] {
  const limit = Math.min(Math.max(query.limit ?? 100, 1), AUDIT_RING);
  const rows = (
    query.since !== undefined
      ? sql
          .exec(
            `SELECT * FROM durelate_audit WHERE seq > ? ORDER BY seq DESC LIMIT ?`,
            query.since,
            limit,
          )
          .toArray()
      : sql.exec(`SELECT * FROM durelate_audit ORDER BY seq DESC LIMIT ?`, limit).toArray()
  ) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    seq: Number(row.seq),
    at: Number(row.at),
    principal: String(row.principal),
    mode: row.mode === "read" ? "read" : "read_write",
    statement: String(row.statement),
    hash: String(row.hash),
    rows: Number(row.rows),
    elapsed_ms: Number(row.elapsed_ms),
    code: row.code === null || row.code === undefined ? null : String(row.code),
  }));
}

/** How many entries the ring holds. */
export function auditCount(sql: SqlStorage): number {
  const row = sql.exec(`SELECT COUNT(*) AS n FROM durelate_audit`).toArray()[0] as
    | { n: number }
    | undefined;
  return Number(row?.n ?? 0);
}
