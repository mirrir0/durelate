/**
 * Neo4j Query API v2, over durelate's Durable Object.
 *
 * The statement shape is Neo4j's, so HTTP-first tooling, `relate pull`/`push`
 * and anything that speaks Query API v2 work against a graph unchanged. This
 * module is the wire translation — it owns no engine state and makes no
 * decisions about authorization.
 *
 * Two things it does *not* do:
 *
 * - **It never invents an error code.** The engine classifies its own failures
 *   (`errorCode`, `errorGqlStatus`, `errorStage`, `errorRetryable`), and the
 *   code passes through verbatim. The old substring classifier is gone.
 * - **It never forwards an internal message.** The engine's `client_message`
 *   already redacts the internal stage, so a storage failure cannot leak a
 *   host path through the wire.
 */

import { ENGINE_VERSION, type WireEnvelope } from "./wire.ts";

/** `GET /` — the document tooling probes before it has credentials. */
export const discovery = (origin: string) => ({
  query: `${origin}/db/{databaseName}/query/v2`,
  transaction: `${origin}/db/{databaseName}/query/v2/tx`,
  neo4j_version: ENGINE_VERSION,
  neo4j_edition: "community",
  auth_config: { oidc_providers: [] },
  // durelate's own surface, additive and outside the Neo4j document's
  // vocabulary: a client that only knows Neo4j ignores these.
  durelate: {
    wire_version: "1",
    service: `${origin}/service`,
    openapi: `${origin}/openapi.json`,
    schema: `${origin}/graphs/{id}/schema`,
    audit: `${origin}/graphs/{id}/audit`,
    // A graph speaks one dialect, fixed at creation. A client that only knows
    // Cypher can check this before it sends a statement.
    engines: [
      { engine: "relate", dialect: "cypher" },
      { engine: "pglite", dialect: "postgres" },
      { engine: "sqlite", dialect: "sqlite" },
      { engine: "duckdb", dialect: "duckdb" },
    ],
  },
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
export const v2Success = (envelope: WireEnvelope) => {
  const data = {
    fields: envelope.columns ?? [],
    values: (envelope.rows ?? []).map((row) =>
      (envelope.columns ?? []).map((column) => row[column] ?? null),
    ),
  };
  const out: Record<string, unknown> = { data };
  if (envelope.notifications && envelope.notifications.length > 0) {
    out.notifications = envelope.notifications;
  }
  const stats = envelope.stats ?? {};
  if (Object.values(stats).some((value) => typeof value === "number" && value !== 0)) {
    out.stats = stats;
  }
  return out;
};

/** A statement that failed, as the v2 error body. The code is the engine's. */
export const v2Failure = (envelope: WireEnvelope, fallbackCode: string) =>
  v2Error(envelope.errorCode ?? fallbackCode, envelope.error ?? "statement failed");

/** Request bodies the statement endpoint accepts. */
export const ACCEPTED_CONTENT_TYPES = ["application/json", "application/vnd.neo4j.query"];

export function acceptsContentType(value: string | null): boolean {
  if (!value) return false;
  const base = value.split(";")[0]!.trim().toLowerCase();
  return base === "application/json" || base.startsWith("application/vnd.neo4j.query");
}

export type AccessMode = "READ" | "WRITE";

export interface V2Statement {
  dialect?: string;
  statement?: string;
  parameters?: Record<string, unknown> | unknown[];
  maxExecutionTime?: number;
  accessMode?: AccessMode;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validate a statement request. `statement` is optional on the tx routes (an
 * empty body begins or keeps alive a transaction), required elsewhere — the
 * caller decides by passing `requireStatement`.
 */
export function parseStatement(
  body: unknown,
  options: { requireStatement: boolean },
): V2Statement | { error: V2Error } {
  if (body === null || body === undefined || body === "") {
    return options.requireStatement
      ? { error: { code: "Neo.ClientError.Request.Invalid", message: "statement is required" } }
      : {};
  }
  if (!isRecord(body)) {
    return { error: { code: "Neo.ClientError.Request.Invalid", message: "body must be a JSON object" } };
  }

  const { statement, parameters, maxExecutionTime, accessMode, dialect } = body as Record<string, unknown>;
  if (statement !== undefined && (typeof statement !== "string" || statement.trim() === "")) {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: "statement must be a non-empty string" },
    };
  }
  if (options.requireStatement && typeof statement !== "string") {
    return { error: { code: "Neo.ClientError.Request.Invalid", message: "statement is required" } };
  }
  // Cypher parameters are named (an object); SQL's are positional (an array).
  // The host accepts both and lets the engine decide which it can bind.
  if (parameters !== undefined && !isRecord(parameters) && !Array.isArray(parameters)) {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: "parameters must be an object or an array" },
    };
  }
  if (maxExecutionTime !== undefined && typeof maxExecutionTime !== "number") {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: "maxExecutionTime must be a number" },
    };
  }
  if (
    accessMode !== undefined &&
    typeof accessMode === "string" &&
    !["READ", "WRITE"].includes(accessMode.toUpperCase())
  ) {
    return {
      error: { code: "Neo.ClientError.Request.Invalid", message: 'accessMode must be "READ" or "WRITE"' },
    };
  }

  if (dialect !== undefined && typeof dialect !== "string") {
    return { error: { code: "Neo.ClientError.Request.Invalid", message: "dialect must be a string" } };
  }

  return {
    ...(typeof statement === "string" ? { statement } : {}),
    ...(typeof dialect === "string" ? { dialect } : {}),
    ...(isRecord(parameters) || Array.isArray(parameters) ? { parameters } : {}),
    ...(typeof maxExecutionTime === "number" ? { maxExecutionTime } : {}),
    ...(typeof accessMode === "string" ? { accessMode: accessMode.toUpperCase() as AccessMode } : {}),
  };
}

/**
 * `Authorization: Basic <base64>` with the graph token as the password, or
 * `Bearer <token>`. The username is ignored: a graph has tokens, not a user
 * directory — the same reason Relate itself calls its roles "not a security
 * boundary inside the database".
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

/**
 * The `transaction` block a tx route answers with: the id the client pins, and
 * when the registry will sweep it if the client goes quiet.
 */
export const transactionBlock = (id: string, expiresAt: number | null) =>
  expiresAt === null ? { id } : { id, expires: new Date(expiresAt).toISOString() };
