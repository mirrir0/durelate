/**
 * Caps: the numbers that stop one request from taking a Durable Object down.
 *
 * A Durable Object has 128 MB and one thread, and the engine materialises a
 * whole result before the reply seam — there is no cursor to abandon. So the
 * only honest protection is to bound the answer and refuse the request that
 * exceeds it, with a typed error rather than an out-of-memory kill.
 *
 * Three layers, each narrowing the last:
 *
 *   operator   MAX_ROWS / MAX_ENVELOPE_BYTES / MAX_BODY_BYTES / MAX_EXECUTION_MS
 *   token      what the owner granted a data token (never wider than operator)
 *   request    `maxExecutionTime`, clamped to the token's budget
 *
 * Storage is *reported*, not enforced: a write cannot be refused mid-statement
 * without a transaction to unwind, so `GET /graphs/:id` reports bytes and the
 * caller alerts on them.
 */

export interface Caps {
  /** Rows one statement may return. */
  maxRows: number;
  /** Serialized bytes one envelope may occupy. */
  maxEnvelopeBytes: number;
  /** Bytes one request body may occupy. */
  maxBodyBytes: number;
  /** Milliseconds one statement may run. */
  maxExecutionMs: number;
}

export const DEFAULT_CAPS: Caps = {
  maxRows: 10_000,
  maxEnvelopeBytes: 4 * 1024 * 1024,
  maxBodyBytes: 1024 * 1024,
  maxExecutionMs: 30_000,
};

/** What a data token may narrow. Absent means "the operator's". */
export interface TokenCaps {
  maxRows?: number;
  maxExecutionMs?: number;
}

const positive = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** The operator's caps, from the Worker's environment. */
export function capsFromEnv(env: {
  MAX_ROWS?: string;
  MAX_ENVELOPE_BYTES?: string;
  MAX_BODY_BYTES?: string;
  MAX_EXECUTION_MS?: string;
}): Caps {
  return {
    maxRows: positive(env.MAX_ROWS, DEFAULT_CAPS.maxRows),
    maxEnvelopeBytes: positive(env.MAX_ENVELOPE_BYTES, DEFAULT_CAPS.maxEnvelopeBytes),
    maxBodyBytes: positive(env.MAX_BODY_BYTES, DEFAULT_CAPS.maxBodyBytes),
    maxExecutionMs: positive(env.MAX_EXECUTION_MS, DEFAULT_CAPS.maxExecutionMs),
  };
}

export interface Effective {
  maxRows: number;
  maxExecutionMs: number;
}

/**
 * The budget one statement actually gets: the request's ask, clamped by the
 * token, clamped by the operator. A request can always ask for *less*.
 */
export function effectiveCaps(
  operator: Caps,
  token: TokenCaps | undefined,
  requestedMs: number | undefined,
): Effective {
  const tokenMs = token?.maxExecutionMs;
  const ceiling = Math.min(
    operator.maxExecutionMs,
    tokenMs !== undefined && tokenMs > 0 ? tokenMs : operator.maxExecutionMs,
  );
  const asked = requestedMs !== undefined && requestedMs > 0 ? Math.floor(requestedMs) : ceiling;
  return {
    maxRows: Math.min(
      operator.maxRows,
      token?.maxRows !== undefined && token.maxRows > 0 ? token.maxRows : operator.maxRows,
    ),
    maxExecutionMs: Math.max(1, Math.min(asked, ceiling)),
  };
}

export type CapViolation = { code: string; message: string };

/** Rows or bytes over the budget. Checked before the body is written. */
export function envelopeViolation(
  envelope: { rows: unknown[]; bytes: number },
  caps: Effective,
): CapViolation | undefined {
  if (envelope.rows.length > caps.maxRows) {
    return {
      code: "Neo.ClientError.Statement.ResultLimitExceeded",
      message:
        `result has ${envelope.rows.length} rows, over this credential's limit of ` +
        `${caps.maxRows}; add a LIMIT, or mint a token with a wider maxRows`,
    };
  }
  return undefined;
}

/** Bytes over the envelope budget, checked on the serialized body. */
export function envelopeBytesViolation(bytes: number, limit: number): CapViolation | undefined {
  if (bytes <= limit) return undefined;
  return {
    code: "Neo.ClientError.Statement.ResultLimitExceeded",
    message: `result is ${bytes} bytes, over this credential's envelope limit of ${limit}`,
  };
}

/** A request body over the body budget. */
export function bodyViolation(bytes: number, caps: Caps): CapViolation | undefined {
  if (bytes <= caps.maxBodyBytes) return undefined;
  return {
    code: "Neo.ClientError.Request.EntityTooLarge",
    message: `request body is ${bytes} bytes, over the limit of ${caps.maxBodyBytes}`,
  };
}

/** The `maxExecutionTime` a request asked for, in milliseconds. */
export function requestedExecutionMs(body: {
  maxExecutionTime?: unknown;
  maxExecutionTimeMs?: unknown;
}): number | undefined {
  // `maxExecutionTime` is Neo4j's field and is milliseconds (Neo4j's HTTP API
  // reads milliseconds; relate's *native* HTTP surface reads seconds, a
  // divergence durelate does not inherit). `maxExecutionTimeMs` is the
  // explicit spelling, for a client that would rather not rely on that.
  for (const value of [body.maxExecutionTime, body.maxExecutionTimeMs]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  }
  return undefined;
}
