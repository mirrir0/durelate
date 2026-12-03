/**
 * Identifiers and secrets.
 *
 * A graph's id is opaque, immutable and the *only* thing durelate addresses it
 * by: the Durable Object name, the OPFS store name and every URL segment. The
 * human name belongs to whoever owns the graph, lives in D1 as a mutable
 * column, and never reaches storage — so renaming a graph cannot move a byte.
 *
 * Ids are ULIDs: 48 bits of millisecond timestamp and 80 bits of randomness in
 * Crockford base32. Lexicographic order is creation order, which is the order
 * the registry lists by, and the alphabet is a subset of `[A-Za-z0-9_-]` — the
 * grammar the engine's OPFS store name accepts.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const TIME_CHARS = 10;
const RANDOM_CHARS = 16;

/** A ULID at `now`, or at the given millisecond timestamp. */
export function ulid(now = Date.now()): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > 0xffffffffffff) {
    throw new RangeError(`durelate: ${now} is not a 48-bit millisecond timestamp`);
  }
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);

  let time = now;
  const timePart = new Array<string>(TIME_CHARS);
  for (let i = TIME_CHARS - 1; i >= 0; i--) {
    timePart[i] = CROCKFORD[time % 32]!;
    time = Math.floor(time / 32);
  }

  // 80 random bits → 16 chars: one bit of the first byte pads the leading
  // character, so each character reads exactly five bits.
  let bits = 0;
  let value = 0;
  let randomPart = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      randomPart += CROCKFORD[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) randomPart += CROCKFORD[(value << (5 - bits)) & 31]!;

  return `${timePart.join("")}${randomPart.slice(0, RANDOM_CHARS)}`;
}

/** A graph id. The `g_` prefix makes a stray id self-describing in a log. */
export const newGraphId = (): string => `g_${ulid()}`;

/** A tenant id. */
export const newTenantId = (): string => `t_${ulid()}`;

/** A snapshot id. Snapshots are ULID-addressed like everything else. */
export const newSnapshotId = (): string => `s_${ulid()}`;

/** A transaction id: process-local, never reused (`tx-1`, `tx-2`, …). */
export const txId = (sequence: number): string => `tx-${sequence}`;

/** The graph-name grammar, for the *display* name. */
export const GRAPH_NAME = /^[a-z0-9][a-z0-9_-]{1,62}$/;

/**
 * The id grammar.
 *
 * Deliberately wider than the display name and narrower than "anything": the
 * id is interpolated into a Durable Object name and an OPFS store name, both of
 * which accept `[A-Za-z0-9_-]` only.
 */
export const GRAPH_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const isGraphId = (value: string): boolean => GRAPH_ID.test(value);

export const isGraphName = (value: string): boolean => GRAPH_NAME.test(value);

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** `n` random bytes, hex encoded. */
export function randomHex(n: number): string {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

/**
 * Tokens.
 *
 * Two kinds, both shown once:
 *
 *   ok_<64 hex>            the owner token: every control-plane verb
 *   dk_<8 hex>_<64 hex>    a data token: queries, and nothing else
 *
 * A data token carries its id in the clear so verification is one lookup and
 * one compare, not a scan over every token a graph ever minted.
 */
export const OWNER_PREFIX = "ok_";
export const DATA_PREFIX = "dk_";
export const TENANT_PREFIX = "tk_";

/** A tenant key: the credential a control plane mints graphs with. */
export const newTenantKey = (): string => `${TENANT_PREFIX}${randomHex(32)}`;

/** The secret half of a tenant key, or undefined when it is not one. */
export function tenantKeySecret(token: string): string | undefined {
  if (!token.startsWith(TENANT_PREFIX)) return undefined;
  const secret = token.slice(TENANT_PREFIX.length);
  return /^[0-9a-f]{64}$/.test(secret) ? secret : undefined;
}

export const newOwnerToken = (): string => `${OWNER_PREFIX}${randomHex(32)}`;

export const newDataToken = (): { id: string; secret: string; token: string } => {
  const id = randomHex(4);
  const secret = randomHex(32);
  return { id, secret, token: `${DATA_PREFIX}${id}_${secret}` };
};

export type ParsedToken =
  | { kind: "owner"; secret: string }
  | { kind: "data"; id: string; secret: string };

export function parseToken(token: string): ParsedToken | undefined {
  if (token.startsWith(OWNER_PREFIX)) {
    const secret = token.slice(OWNER_PREFIX.length);
    return /^[0-9a-f]{64}$/.test(secret) ? { kind: "owner", secret } : undefined;
  }
  if (token.startsWith(DATA_PREFIX)) {
    const match = /^([0-9a-f]{8})_([0-9a-f]{64})$/.exec(token.slice(DATA_PREFIX.length));
    if (!match) return undefined;
    return { kind: "data", id: match[1]!, secret: match[2]! };
  }
  return undefined;
}

export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(new Uint8Array(digest));
};

/** The same hash over bytes, for snapshot images that are not text. */
export const sha256Bytes = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return hex(new Uint8Array(digest));
};

/** Length-independent compare, so a wrong token leaks nothing by timing. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
