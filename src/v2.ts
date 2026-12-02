/**
 * Neo4j Query API v2 envelope, over the Durable Object's own envelope.
 *
 * Relate's native HTTP surface (`surfaces/relate-http`) implements the Neo4j
 * Query API v2 statement endpoint, and `relate pull`/`push` speak it. The
 * engine already returns everything that surface needs — this module is the
 * wire translation, not a second engine.
 *
 * Deliberate limits, stated rather than faked:
 *
 * - **Auto-commit only.** `/tx` routes answer a typed error. The WASM bundle
 *   exposes `execute`/`executeScript` and no begin/commit, so there is no
 *   transaction to pin; inventing one would be a lie a client could trip on.
 * - **Codes are best-effort.** The WASM envelope carries an error *message*
 *   and no SQLSTATE, so {@link codeFor} classifies on the message. Messages
 *   pass through verbatim; only the code is inferred.
 */

import type { WireEnvelope } from "./relate.ts";

export const RELATE_VERSION = "1.5.1";

/** `GET /` — the document tooling probes before it has credentials. */
export const discovery = () => ({
  query: "/db/{databaseName}/query/v2",
  transaction: "/db/{databaseName}/query/v2/tx",
  neo4j_version: RELATE_VERSION,
  neo4j_edition: "community",
  auth_config: { oidc_providers: [] },
});

export interface V2Error {
  code: string;
  message: string;
}

export const v2Error = (code: string, message: string): { errors: V2Error[] } => ({
  errors: [{ code, message }],
});

/**
 * The success envelope: `fields` positionally matched by each row's `values`.
 * The engine returns row objects, so the projection is by column order — the
 * same order `columns` already carries.
 */
export const v2Success = (envelope: WireEnvelope) => ({
  data: {
    fields: envelope.columns,
    values: envelope.rows.map((row) => envelope.columns.map((column) => row[column] ?? null)),
  },
});

/** The engine's message → a Neo4j-shaped code. Classification only; the
 *  message itself is never rewritten. */
export function codeFor(message: string): string {
  const text = message.toLowerCase();
  if (text.includes("parse error") || text.includes("syntax error")) {
    return "Neo.ClientError.Statement.SyntaxError";
  }
  if (text.includes("unknown function") || text.includes("unknown procedure")) {
    return "Neo.ClientError.Statement.SyntaxError";
  }
  if (text.includes("not found") || text.includes("graph not found")) {
    return "Neo.ClientError.Database.DatabaseNotFound";
  }
  if (text.includes("unauthorized") || text.includes("authentication")) {
    return "Neo.ClientError.Security.Unauthorized";
  }
  if (text.includes("timeout") || text.includes("timed out")) {
    return "Neo.ClientError.Transaction.TransactionTimedOut";
  }
  return "Neo.DatabaseError.General.UnknownError";
}

/** Request bodies the statement endpoint accepts. */
export interface V2Request {
  statement?: unknown;
  parameters?: unknown;
}

export interface V2Statement {
  statement: string;
  parameters?: Record<string, unknown>;
}

/**
 * Validate a statement request. Returns the accepted content types so the
 * caller can answer 415 with the same list it enforces.
 */
export const ACCEPTED_CONTENT_TYPES = ["application/json", "application/vnd.neo4j.query"];

export function acceptsContentType(value: string | null): boolean {
  if (!value) return false;
  const base = value.split(";")[0]!.trim().toLowerCase();
  return base === "application/json" || base.startsWith("application/vnd.neo4j.query");
}

export function parseStatement(body: unknown): V2Statement | { error: V2Error } {
  if (typeof body !== "object" || body === null) {
    return { error: { code: "Neo.ClientError.Request.Invalid", message: "body must be a JSON object" } };
  }
  const { statement, parameters } = body as V2Request;
  if (typeof statement !== "string" || statement.trim() === "") {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: "statement is required" },
    };
  }
  if (parameters !== undefined && (typeof parameters !== "object" || parameters === null || Array.isArray(parameters))) {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: "parameters must be an object" },
    };
  }
  return { statement, parameters: parameters as Record<string, unknown> | undefined };
}

/**
 * `Authorization: Basic <base64>` with the graph token as the password, or
 * `Bearer <token>`. The username is ignored: a graph has one token, not a
 * user directory — the same reason Relate itself calls its roles "not a
 * security boundary inside the database".
 */
export function tokenFromAuthorization(header: string | null): string | null {
  if (!header) return null;
  const match = /^(\w+)\s+(.+)$/.exec(header.trim());
  if (!match) return null;
  const [, scheme, credentials] = match as unknown as [string, string, string];
  if (scheme.toLowerCase() === "bearer") return credentials;
  if (scheme.toLowerCase() === "basic") {
    try {
      const decoded = atob(credentials);
      const separator = decoded.indexOf(":");
      if (separator === -1) return decoded;
      return decoded.slice(separator + 1);
    } catch {
      return null;
    }
  }
  return null;
}
