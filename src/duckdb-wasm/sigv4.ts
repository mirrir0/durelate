/**
 * AWS Signature Version 4, for the S3 requests this host makes.
 *
 * The signing lives here rather than in the module because it needs a hash and
 * four HMACs, and a Worker already has both: `crypto.subtle` is the platform's
 * WebCrypto, with no OpenSSL to compile into wasm. That is the whole reason S3
 * is possible at all in this host — the database never signs anything, the
 * Durable Object does.
 *
 * Only what an S3 GET needs is implemented: canonical request, string to sign,
 * signing key, `Authorization` header. There is no query-string
 * pre-signing (that is `?X-Amz-Signature=` for handing URLs to someone else) and
 * no chunked upload signing.
 */

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** For temporary credentials from STS or an instance role. */
  sessionToken?: string;
}

export interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";

const encoder = new TextEncoder();

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(new Uint8Array(digest));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key as unknown as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return new Uint8Array(signature);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** `20130524T000000Z` and `20130524`, from one instant. */
export function amzDate(now: Date): { timestamp: string; date: string } {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { timestamp, date: timestamp.slice(0, 8) };
}

/** RFC 3986 encoding: SigV4 wants `~` unescaped and everything else escaped. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `s3://bucket/key` → `https://bucket.s3.<region>.amazonaws.com/key`. */
export function s3Url(bucket: string, key: string, region: string, endpoint?: string): string {
  const host = endpoint ? endpoint.replace(/^https?:\/\//, "").replace(/\/$/, "") : `${bucket}.s3.${region}.amazonaws.com`;
  // Path-style addressing for a custom endpoint (MinIO, R2, a test server);
  // virtual-hosted style is what AWS wants for its own.
  const path = endpoint ? `/${bucket}/${key}` : `/${key}`;
  return `https://${host}${path.split("/").map(encodeRfc3986).join("/")}`;
}

/**
 * Sign an S3 request.
 *
 * `payloadHash` defaults to `UNSIGNED-PAYLOAD`, which S3 accepts over HTTPS for
 * signed requests and which saves hashing a body we are not sending. A caller
 * that signs a PUT should pass the body's SHA-256.
 */
export async function signS3Request(options: {
  method: string;
  url: string;
  credentials: S3Credentials;
  region: string;
  headers?: Record<string, string>;
  payloadHash?: string;
  now?: Date;
}): Promise<SignedRequest> {
  const { method, url, credentials, region } = options;
  const parsed = new URL(url);
  const { timestamp, date } = amzDate(options.now ?? new Date());

  const headers: Record<string, string> = {
    host: parsed.host,
    "x-amz-date": timestamp,
    "x-amz-content-sha256": options.payloadHash ?? "UNSIGNED-PAYLOAD",
    ...lowerKeys(options.headers ?? {}),
  };
  if (credentials.sessionToken) headers["x-amz-security-token"] = credentials.sessionToken;

  // The query string is signed as-is, sorted, with RFC 3986 encoding.
  const query = [...parsed.searchParams.entries()]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname,
    query,
    canonicalHeaders,
    signedHeaders,
    headers["x-amz-content-sha256"]!,
  ].join("\n");

  const scope = `${date}/${region}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, timestamp, scope, await sha256Hex(canonicalRequest)].join("\n");

  // The key chain: date → region → service → signing.
  const kDate = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), date);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, SERVICE);
  const kSigning = await hmac(kService, "aws4_request");
  const signature = toHex(await hmac(kSigning, stringToSign));

  return {
    url,
    headers: {
      ...stripInternal(headers),
      authorization:
        `${ALGORITHM} Credential=${credentials.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

function lowerKeys(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
}

/** `host` is set by the platform from the URL, not passed as a header. */
function stripInternal(headers: Record<string, string>): Record<string, string> {
  const { host: _host, ...rest } = headers;
  return rest;
}
