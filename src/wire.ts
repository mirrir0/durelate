/**
 * The wire: one JSON envelope, one JSON error body, one version.
 *
 * The statement envelope is the engine's own (`relate::execute_wire`), with the
 * classification fields the wasm build now carries beside the message
 * (`errorCode`, `errorGqlStatus`, `errorStage`, `errorRetryable`). Everything
 * durelate adds — the schema document, the audit page, caps — rides the same
 * version header and is described by `GET /openapi.json`.
 *
 * This module is the single place a response is built, so no route can invent
 * a second error shape.
 */

/**
 * The wire version. Bumped when a *breaking* change lands; additive fields do
 * not bump it. The v2 statement shape is Neo4j's, and stays theirs.
 */
import type { EngineResult } from "./engines/types.ts";

export const WIRE_VERSION = "1";

/** The engine build the wire speaks to. One place; the schema cites it. */
export const ENGINE_VERSION = "1.5.1";

export const WIRE_VERSION_HEADER = "x-durelate-version";

export interface WireEnvelope {
  columns: string[];
  columnTypes?: string[];
  rows: Array<Record<string, unknown>>;
  stats: Record<string, number>;
  notifications?: unknown[];
  elapsed_ms?: number;
  plan?: unknown;
  error: string | null;
  /** The engine's Neo4j status code (ADR-0502), when it classified the error. */
  errorCode?: string;
  errorGqlStatus?: string;
  errorStage?: string;
  errorRetryable?: boolean;
}

export const parseEnvelope = (json: string): WireEnvelope => JSON.parse(json) as WireEnvelope;

/**
 * The envelope a result is published as.
 *
 * The engine's own fields are carried, not translated: `columns`, `rows`,
 * `stats`, `notifications`, `plan` are the engine's vocabulary, and the
 * classification fields are the ones the engine produced. What the host adds
 * is the guarantee that every engine publishes this shape and no other.
 */
export const envelopeOf = (result: EngineResult): WireEnvelope => ({
  columns: result.columns,
  ...(result.columnTypes ? { columnTypes: result.columnTypes } : {}),
  rows: result.rows,
  stats: result.stats,
  ...(result.notifications ? { notifications: result.notifications } : {}),
  ...(result.elapsed_ms !== undefined ? { elapsed_ms: result.elapsed_ms } : {}),
  ...(result.plan !== undefined ? { plan: result.plan } : {}),
  error: result.error ? result.error.message : null,
  ...(result.error
    ? {
        errorCode: result.error.code,
        ...(result.error.gqlStatus ? { errorGqlStatus: result.error.gqlStatus } : {}),
        ...(result.error.stage ? { errorStage: result.error.stage } : {}),
        ...(result.error.retryable !== undefined ? { errorRetryable: result.error.retryable } : {}),
      }
    : {}),
});

/** The same envelope, serialised — what a route writes to the wire. */
export const envelopeJson = (result: EngineResult): string => JSON.stringify(envelopeOf(result));

/** A durelate-shaped error body: Neo4j's `errors` array, one entry. */
export interface WireError {
  code: string;
  message: string;
}

export const errorBody = (code: string, message: string): { errors: WireError[] } => ({
  errors: [{ code, message }],
});

const baseHeaders = (): Record<string, string> => ({
  "content-type": "application/json; charset=utf-8",
  [WIRE_VERSION_HEADER]: WIRE_VERSION,
});

/** A JSON response, always stamped with the wire version. */
export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { ...baseHeaders(), ...headers },
  });
}

/** An error response in the one error shape. */
export function fail(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return json(errorBody(code, message), status, headers);
}

/**
 * The codes durelate raises itself. Everything the *engine* classifies arrives
 * with its own code and passes through untouched; these are the boundary's own
 * refusals, all inside Neo4j's `Neo.ClientError` namespace so a client that
 * already switches on the first two segments keeps working.
 */
export const Codes = {
  unauthorized: "Neo.ClientError.Security.Unauthorized",
  forbidden: "Neo.ClientError.Security.Forbidden",
  notFound: "Neo.ClientError.Request.Invalid",
  graphNotFound: "Neo.ClientError.Database.DatabaseNotFound",
  methodNotAllowed: "Neo.ClientError.Request.Invalid",
  invalidRequest: "Neo.ClientError.Request.Invalid",
  unsupportedMediaType: "Neo.ClientError.Request.Invalid",
  bodyTooLarge: "Neo.ClientError.Request.EntityTooLarge",
  resultLimit: "Neo.ClientError.Statement.ResultLimitExceeded",
  envelopeLimit: "Neo.ClientError.Statement.ResultLimitExceeded",
  txNotFound: "Neo.ClientError.Transaction.TransactionNotFound",
  txExpired: "Neo.ClientError.Transaction.TransactionTimedOut",
  txTooMany: "Neo.ClientError.Transaction.TransactionLimitExceeded",
  txFailed: "Neo.ClientError.Transaction.TransactionFailed",
  txUnsupported: "Neo.ClientError.Request.Invalid",
  graphExists: "Neo.ClientError.Schema.ConstraintValidationFailed",
  conflict: "Neo.ClientError.Request.Invalid",
  registryUnavailable: "Neo.TransientError.General.DatabaseUnavailable",
  internal: "Neo.DatabaseError.General.UnknownError",
} as const;
