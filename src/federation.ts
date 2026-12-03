/**
 * Federation: one database reading another one's rows while the other owns them.
 *
 * There are two ways for two databases to meet. The first is a **mount**: copy
 * the peer's bytes, work on the copy, send it back. That is `POST /attach`, and
 * it is the right shape for a snapshot — an export, a migration, a backup that
 * someone then queries.
 *
 * This is the second. A **link** holds no bytes: before each statement, the
 * host asks the peer for the rows the statement mentions, and the peer answers
 * from its own store, in its own process, at that moment. A write goes back the
 * same way. Nothing is copied into this database's file, so nothing can go
 * stale, and there is no write-back to conflict.
 *
 * What that costs is visible in the SQL: a federated relation can be read but
 * not written, because the relation is a table the host loaded, not a file the
 * engine owns. So a write is a call — {@link applyRoute} — rather than an
 * `INSERT`, and it lands on the peer in one transaction.
 *
 * The host does every hop. An engine never learns it has peers: `catalog` and
 * `load` hand it rows that are already in hand, exactly as `attach` hands it
 * bytes. That is what keeps "the host owns egress, the database owns bytes"
 * true for a link as much as for a mount.
 */

import type { Env } from "./env.ts";
import type { EngineKind, RelationRows, RelationType } from "./engines/types.ts";

/** The header that stops a fan-out from becoming a chain. */
export const HOP_HEADER = "x-durelate-hop";

/**
 * A link that failed, in the wire's own vocabulary.
 *
 * A federated statement touches a database this object does not own, so its
 * failures have to be told apart from the local engine's: "the peer refused"
 * and "the statement is wrong here" are different problems for the caller.
 */
export class FederationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "FederationError";
  }
}

/**
 * One link, as the object holds it.
 *
 * `token` is the peer's own credential, supplied by whoever made the link and
 * kept only in memory for as long as it lasts. It is never written to storage
 * and never audited: an audit entry names the peer, not the key to it.
 */
export interface Link {
  peer: string;
  engine: EngineKind;
  token: string;
  /** Rows one relation fetch may return. */
  maxRows: number;
  /** Whether the credential it was made with may write to the peer. */
  writable: boolean;
  /** Relations fetched since the link was made, for `GET /federate`. */
  reads: number;
}

/**
 * A relation a statement mentions.
 *
 * The scanner is deliberately an over-approximation: matching something that is
 * not a relation costs one fetch and one error from the peer, while missing one
 * would run the statement against a table that is not there.
 */
export interface RelationRef {
  alias: string;
  relation: string;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Every `alias.relation` in a statement that names a known alias.
 *
 * A scanner rather than a parser, because the host has no business parsing four
 * dialects — but it has to skip what the engine would skip: string literals,
 * quoted identifiers and comments. A quoted identifier that names an alias is
 * matched (`"warehouse"."customers"`), since that is how a caller escapes a
 * name, not how they avoid federation.
 */
export function referencedRelations(statement: string, aliases: ReadonlySet<string>): RelationRef[] {
  const found = new Map<string, RelationRef>();
  const lower = new Set([...aliases].map((alias) => alias.toLowerCase()));
  const text = statement;
  const skipSpace = (from: number): number => {
    let at = from;
    while (at < text.length && /\s/.test(text[at]!)) at += 1;
    return at;
  };

  /** An identifier at `from` — bare, `"quoted"` or `` `quoted` `` — and where it ends. */
  const readIdent = (from: number): { name: string; next: number } | null => {
    const char = text[from];
    if (char === '"' || char === "`") {
      const close = text.indexOf(char, from + 1);
      if (close === -1) return null;
      return { name: text.slice(from + 1, close), next: close + 1 };
    }
    if (!/[A-Za-z_]/.test(char ?? "")) return null;
    let at = from;
    while (at < text.length && /[A-Za-z0-9_$]/.test(text[at]!)) at += 1;
    return { name: text.slice(from, at), next: at };
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index]!;

    // Comments: `--` to end of line, `/* … */` to the closing marker.
    if (char === "-" && text[index + 1] === "-") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end + 1;
      continue;
    }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 2;
      continue;
    }
    // String literals: a single quote, doubled to escape. Cypher and SQL agree
    // on this, so one rule covers both. A backslash escape is skipped as a
    // pair, which is enough to stay out of the literal's way.
    if (char === "'") {
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\") {
          index += 2;
          continue;
        }
        if (text[index] === "'") {
          if (text[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }

    const first = readIdent(index);
    if (!first) {
      index += 1;
      continue;
    }
    const afterFirst = skipSpace(first.next);
    if (text[afterFirst] !== ".") {
      index = first.next;
      continue;
    }
    const afterDot = skipSpace(afterFirst + 1);
    const second = readIdent(afterDot);
    if (!second) {
      index = afterFirst + 1;
      continue;
    }
    if (lower.has(first.name.toLowerCase())) {
      const alias = first.name.toLowerCase();
      found.set(`${alias}\u0000${second.name}`, { alias, relation: second.name });
    }
    index = second.next;
  }

  return [...found.values()];
}

/** Whether a name may be used as an alias or a relation in a link. */
export const isLinkName = (name: string): boolean => IDENT.test(name);

/**
 * Which namespace reaches a given engine's objects.
 *
 * Production binds one namespace per engine family across scripts, so an object
 * that federates has to say *which* script hosts the peer — it cannot reach a
 * peer that is not bound to it. `GRAPH` is the single-script shape used by
 * `wrangler dev` and the tests, and it is the fallback because in that shape it
 * hosts every engine.
 */
export function namespaceFor(env: Env, engine: EngineKind): DurableObjectNamespace | null {
  const bound =
    engine === "pglite"
      ? env.GRAPH_PGLITE
      : engine === "sqlite"
        ? env.GRAPH_SQLITE
        : engine === "duckdb"
          ? env.GRAPH_DUCKDB
          : env.GRAPH_RELATE;
  return bound ?? env.GRAPH ?? null;
}

// -----------------------------------------------------------------------------
// Rows in flight
//
// A relation crosses the boundary as rows, not as a file: the peer has no
// obligation to be a file, and the receiver has no obligation to keep one. The
// only thing both sides must agree on is the column list and its types.

/** The logical type of a column, from whatever the engine calls it. */
export function relationTypeOf(declared: string | null | undefined): RelationType {
  const type = (declared ?? "").toLowerCase();
  if (type === "") return "string";
  if (/(int|serial|bigint|smallint|tinyint|hugeint|ubigint)/.test(type)) return "integer";
  if (/(real|float|double|decimal|numeric|money)/.test(type)) return "number";
  if (/bool/.test(type)) return "boolean";
  if (/(timestamp|datetime|date|time)/.test(type)) return "timestamp";
  return "string";
}

/**
 * A value as it should cross the boundary.
 *
 * Objects are stringified rather than refused: a node property can be a list or
 * a map, and a peer that cannot use it is better served by a string it can
 * inspect than by a failed statement.
 */
export function transferable(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return Number(value);
  return JSON.stringify(value);
}

/** DuckDB's name for a logical type. */
export function duckdbTypeOf(type: RelationType): string {
  switch (type) {
    case "integer":
      return "BIGINT";
    case "number":
      return "DOUBLE";
    case "boolean":
      return "BOOLEAN";
    case "timestamp":
      return "TIMESTAMP";
    default:
      return "VARCHAR";
  }
}

/**
 * Rows as CSV, for the engine that will read them back.
 *
 * CSV rather than JSON because the json extension is not linked into the wasm
 * build, and rather than Arrow because the receiving engine would have to be
 * handed a schema either way — and a CSV with explicit column types is the same
 * schema with fewer moving parts.
 *
 * The null marker is `\N`, which cannot collide with a value: an empty field is
 * written as `""`, so "no value" and "empty value" stay different things.
 */
export function encodeCsv(relation: RelationRows): Uint8Array {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "\\N";
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "\\N";
    if (typeof value === "boolean") return value ? "true" : "false";
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === "") return '""';
    return /[",\n\r]|^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = relation.rows.map((row) => row.map(cell).join(","));
  return new TextEncoder().encode(lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}

/** The `columns = {…}` argument `read_csv` needs, so nothing is inferred. */
export function columnsLiteral(columns: Array<{ name: string; type: RelationType }>): string {
  const entries = columns.map((column) => `'${column.name.replaceAll("'", "''")}': '${duckdbTypeOf(column.type)}'`);
  return `{${entries.join(", ")}}`;
}

// -----------------------------------------------------------------------------
// Writes
//
// A write has to happen after the statement, not during it: DuckDB runs a
// statement to completion inside wasm, and the host cannot await from there. So
// a write is a *diff* — what the statement did to the rows the host loaded —
// applied to the peer that owns them once the statement has returned. That is
// the same shape a transaction has, and it is why a federated relation can be
// written with SQL at all.

/** What a statement did to a loaded relation, as rows in `columns` order. */
export interface RelationChanges {
  added: unknown[][];
  removed: unknown[][];
  changed: unknown[][];
}

export const noChanges = (changes: RelationChanges): boolean =>
  changes.added.length === 0 && changes.removed.length === 0 && changes.changed.length === 0;

/**
 * The rows that differ between what was loaded and what is there now.
 *
 * `null` when the relation has no key: without one, a row cannot be identified,
 * so "changed" and "removed" are guesses. A relation without a key is therefore
 * readable and not writable, which is the only answer that cannot corrupt
 * anything.
 */
export function diffRelation(before: RelationRows, after: RelationRows): RelationChanges | null {
  const keyAt = before.key.map((name) => before.columns.findIndex((column) => column.name === name));
  if (keyAt.length === 0 || keyAt.some((index) => index < 0)) return null;

  const identity = (row: unknown[], at: number): string => {
    // A row whose key the peer assigns arrives without one. Two such rows are
    // two rows, not one, so a missing key gets a position of its own instead of
    // collapsing into a single `null`.
    if (before.generated && keyAt.every((index) => row[index] === null || row[index] === undefined)) {
      return `\u0000new:${at}`;
    }
    return keyAt.map((index) => JSON.stringify(row[index] ?? null)).join("\u0000");
  };

  const was = new Map(before.rows.map((row, at) => [identity(row, at), row]));
  const now = new Map(after.rows.map((row, at) => [identity(row, at), row]));

  const added = after.rows.filter((row, at) => !was.has(identity(row, at)));
  const removed = before.rows.filter((row, at) => !now.has(identity(row, at)));
  const changed: unknown[][] = [];
  for (const [id, row] of now) {
    const previous = was.get(id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(row)) changed.push(row);
  }
  return { added, removed, changed };
}

/** How a SQL engine spells an identifier and a bound parameter. */
export interface SqlDialect {
  quote(name: string): string;
  /** 1-based, because Postgres numbers its placeholders and the others do not. */
  placeholder(index: number): string;
}

export const SQLITE_DIALECT: SqlDialect = { quote: (name) => `"${name.replaceAll('"', '""')}"`, placeholder: () => "?" };
export const DUCKDB_DIALECT: SqlDialect = SQLITE_DIALECT;
export const POSTGRES_DIALECT: SqlDialect = {
  quote: (name) => `"${name.replaceAll('"', '""')}"`,
  placeholder: (index) => `$${index}`,
};

/**
 * A change set as statements, for the SQL engines.
 *
 * The host builds them and the engine runs them, because the difference between
 * the three SQL dialects is a quote and a placeholder — not a reason for three
 * copies of the same statement generator.
 */
export function sqlChanges(
  dialect: SqlDialect,
  relation: { name: string; columns: RelationRows["columns"]; key: string[] },
  changes: RelationChanges,
): Array<{ statement: string; params: unknown[] }> {
  const names = relation.columns.map((column) => column.name);
  const keyAt = relation.key.map((name) => names.indexOf(name)).filter((index) => index >= 0);
  const valueAt = names.map((_, index) => index).filter((index) => !keyAt.includes(index));
  const table = dialect.quote(relation.name);
  const out: Array<{ statement: string; params: unknown[] }> = [];

  for (const row of changes.removed) {
    const where = keyAt
      .map((index, at) => `${dialect.quote(names[index]!)} = ${dialect.placeholder(at + 1)}`)
      .join(" AND ");
    out.push({ statement: `DELETE FROM ${table} WHERE ${where}`, params: keyAt.map((index) => row[index]) });
  }

  for (const row of changes.added) {
    const columns = names.map((name) => dialect.quote(name)).join(", ");
    const values = names.map((_, index) => dialect.placeholder(index + 1)).join(", ");
    out.push({ statement: `INSERT INTO ${table} (${columns}) VALUES (${values})`, params: row.slice() });
  }

  for (const row of changes.changed) {
    const sets = valueAt
      .map((index, at) => `${dialect.quote(names[index]!)} = ${dialect.placeholder(at + 1)}`)
      .join(", ");
    const where = keyAt
      .map((index, at) => `${dialect.quote(names[index]!)} = ${dialect.placeholder(valueAt.length + at + 1)}`)
      .join(" AND ");
    out.push({
      statement: `UPDATE ${table} SET ${sets} WHERE ${where}`,
      params: [...valueAt.map((index) => row[index]), ...keyAt.map((index) => row[index])],
    });
  }

  return out;
}

/** A relation with no rows, which is still a relation with columns. */
export function emptyRelation(name: string, columns: RelationRows["columns"], key: string[] = []): RelationRows {
  return { name, columns, key, rows: [], truncated: false };
}
