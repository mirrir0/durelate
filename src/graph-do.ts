/**
 * One Durable Object per graph.
 *
 * The object owns the engine, the credentials that reach it, the transaction
 * registry, the audit ring and the only durable copy of the data. Everything
 * else in durelate is routing.
 *
 * Why a Durable Object and not a Worker: Relate is one graph per store, one
 * process, single-threaded, and its storage layer is a *synchronous* VFS. A
 * Durable Object is the only Cloudflare primitive that gives all three — a
 * single-threaded execution context, synchronous SQLite, and state that
 * outlives the isolate.
 *
 * Two rules hold this file together:
 *
 * 1. **Everything that touches the engine is serialised.** A Durable Object
 *    interleaves requests at every `await`, and `#engine()` awaits an open. A
 *    restore that lands between an open's await and its assignment would hand
 *    the next query a handle to the tables it just replaced. So `fetch` runs
 *    under one queue, and the queue — not a boolean — is what makes a restore
 *    atomic with respect to use.
 * 2. **A statement's failure is data, not an exception.** The engine returns
 *    its envelope with `error` set; the object passes that through and records
 *    it. Only a broken invariant (a trap, a corrupt store) is a 5xx.
 */

import { DurableObject } from "cloudflare:workers";
import { AUDIT_SQL, auditCount, readAudit, recordAudit, statementHash, statementHead } from "./audit.ts";
import { capsFromEnv, effectiveCaps, envelopeBytesViolation, envelopeViolation } from "./caps.ts";
import { liveSlots, reclaim } from "./catalog.ts";
import type { Env } from "./env.ts";
import { exportImage, importImage } from "./image.ts";
import { newDataToken, parseToken, sameHash, sha256Hex, txId } from "./ids.ts";
import { isValidGraphName, openGraph, parseEnvelope, type RelateDb } from "./relate.ts";
import { isWasmTrap } from "./relate-wasm/trap.js";
import { readSchema } from "./schema.ts";
import { Codes, fail, json, type WireEnvelope } from "./wire.ts";

const OWNER_KEY = "owner_token_hash";
const TOKEN_PREFIX = "token:";

/**
 * Fold the WAL once the store has grown this much since the last fold.
 *
 * A byte budget rather than a commit count: one `UNWIND` can write a thousand
 * relationships, so statements say little about WAL growth. The engine's own
 * trigger is 64 MiB or 10 000 commits, and the wasm build has no background
 * checkpoint thread, so a host that writes a little would otherwise never fold.
 */
const CHECKPOINT_GROWTH_BYTES = 256 * 1024;

/**
 * How long an idle store may go unfolded before the alarm folds it anyway.
 *
 * The alarm is the wasm build's replacement for the background checkpoint
 * thread it does not have: a graph written to once and then left alone still
 * folds, and an untouched graph's alarm does nothing.
 */
const CHECKPOINT_INTERVAL_MS = 60_000;

/** A managed transaction's idle deadline, swept on every tx route. */
const TX_IDLE_MS = 60_000;

/** How many managed transactions one graph may hold open at once. */
const TX_MAX_OPEN = 32;

/** The budget an introspection statement gets. They are reads; they are cheap. */
const SCHEMA_TIMEOUT_MS = 5_000;

type Mode = "read" | "read_write";

interface DataToken {
  id: string;
  hash: string;
  mode: Mode;
  created_at: number;
  expires_at: number | null;
  maxRows?: number;
  maxExecutionMs?: number;
}

type Principal =
  | { kind: "owner"; mode: "read_write" }
  | { kind: "data"; mode: Mode; token: DataToken };

interface TxEntry {
  id: string;
  wasmId: number;
  mode: Mode;
  created_at: number;
  last_used: number;
  max_execution_ms: number;
  failed: boolean;
}

type Auth = { ok: true; principal: Principal } | { ok: false; response: Response };

export class Graph extends DurableObject<Env> {
  #db?: RelateDb;
  #foldedAt = 0;
  /** The one queue every engine-touching request runs on. */
  #queue: Promise<unknown> = Promise.resolve();
  #txs = new Map<string, TxEntry>();
  #txSeq = 0;
  #schemaReady = false;

  get #name(): string {
    const name = this.ctx.id.name;
    if (!name) throw new Error("durelate: a graph object must be addressed by name");
    return name;
  }

  /** Serialise an engine-touching operation behind every earlier one. */
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#queue.catch(() => undefined).then(operation);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    return await this.#serialize(() => this.#handle(request));
  }

  async #handle(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Claim: idempotent, and refuses to overwrite an existing claim.
    if (url.pathname === "/init" && request.method === "POST") {
      const { tokenHash } = (await request.json()) as { tokenHash: string };
      const existing = await this.ctx.storage.get<string>(OWNER_KEY);
      if (existing && !sameHash(existing, tokenHash)) {
        return fail(409, Codes.graphExists, "graph already claimed");
      }
      if (!existing) await this.ctx.storage.put(OWNER_KEY, tokenHash);
      await this.#ensureSchema();
      return json({ id: this.#name, claimed: true });
    }

    if (!isValidGraphName(this.#name)) {
      return fail(400, Codes.invalidRequest, "invalid graph id");
    }

    const auth = await this.#authenticate(request);
    if (!auth.ok) return auth.response;
    const principal = auth.principal;

    try {
      return await this.#route(request, url, principal);
    } catch (error) {
      // A Rust panic traps the wasm instance and poisons it for the life of
      // the isolate. Resetting the object is the documented recovery — but a
      // *timeout* is not a trap: it is a typed engine error and must not cost
      // the object.
      if (isWasmTrap(error)) {
        this.#db = undefined;
        this.ctx.abort("relate engine trapped");
        return fail(500, Codes.internal, "the graph engine trapped; the object is restarting");
      }
      return fail(500, Codes.internal, String((error as Error)?.message ?? error));
    }
  }

  // --- routing -------------------------------------------------------------

  async #route(request: Request, url: URL, principal: Principal): Promise<Response> {
    const path = url.pathname;
    const method = request.method;

    if (method === "GET" && path === "/verify") {
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return json({ id: this.#name, principal: "owner" });
    }

    if (method === "GET" && path === "/info") {
      const db = await this.#engine();
      return json({
        id: this.#name,
        bytes: this.#storeBytes(),
        folded_bytes: this.#foldedAt,
        engine: "relate",
        ready: db !== undefined,
        tokens: await this.#tokenCount(),
        transactions: this.#txs.size,
        audit_entries: auditCount(this.ctx.storage.sql),
      });
    }

    if (path === "/query" || path === "/script") {
      if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      return await this.#statement(request, principal, path === "/script");
    }

    if (path === "/schema") {
      if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
      return await this.#schema(url);
    }

    if (path === "/audit") {
      if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      const since = url.searchParams.get("since");
      const limit = url.searchParams.get("limit");
      return json({
        entries: readAudit(this.ctx.storage.sql, {
          since: since === null ? undefined : Number(since),
          limit: limit === null ? undefined : Number(limit),
        }),
      });
    }

    if (path === "/checkpoint") {
      if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#checkpoint();
    }

    if (path === "/export") {
      if (method !== "GET" && method !== "POST") {
        return fail(405, Codes.methodNotAllowed, "method not allowed");
      }
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#export();
    }

    if (path === "/import") {
      if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#import(request);
    }

    if (path === "/wipe") {
      if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#wipe();
    }

    if (path === "/tokens") {
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      if (method === "POST") return await this.#mintToken(request);
      if (method === "GET") return json({ tokens: await this.#listTokens() });
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path.startsWith("/tokens/") && method === "DELETE") {
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#revokeToken(path.slice("/tokens/".length));
    }

    if (path === "/tx" && method === "POST") {
      return await this.#txBegin(request, principal);
    }

    if (path.startsWith("/tx/")) {
      const rest = path.slice("/tx/".length).split("/");
      const id = rest[0] ?? "";
      const action = rest[1];
      if (rest.length > 2) return fail(404, Codes.notFound, "not found");
      if (action === "commit" && method === "POST") {
        return await this.#txCommit(id, request, principal);
      }
      if (action === undefined) {
        if (method === "POST") return await this.#txRun(id, request, principal);
        if (method === "DELETE") return await this.#txRollback(id);
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    return fail(404, Codes.notFound, "not found");
  }

  // --- statements ----------------------------------------------------------

  async #statement(request: Request, principal: Principal, script: boolean): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
      accessMode?: unknown;
    } | null;

    if (!body || typeof body.cypher !== "string" || body.cypher.trim() === "") {
      return fail(400, Codes.invalidRequest, "cypher is required");
    }
    const params =
      body.params && typeof body.params === "object"
        ? JSON.stringify(body.params)
        : null;

    const mode = this.#resolveMode(principal, body.accessMode);
    const budget = effectiveCaps(
      this.#caps,
      principal.kind === "data" ? principal.token : undefined,
      typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
    );

    const db = await this.#engine();
    const started = Date.now();
    db.set_access_mode(mode === "read");
    db.set_statement_timeout(budget.maxExecutionMs);
    try {
      const envelope = script
        ? (db.executeScript(body.cypher, params) as unknown as string[])
        : db.execute(body.cypher, params);
      await this.#maybeFold(db);

      if (script) {
        const envelopes = envelope as unknown as string[];
        const text = JSON.stringify(envelopes);
        const violation = envelopeBytesViolation(
          new TextEncoder().encode(text).length,
          this.#caps.maxEnvelopeBytes,
        );
        if (violation) return fail(413, violation.code, violation.message);
        const totalRows = envelopes.reduce(
          (sum, item) => sum + (parseEnvelope(item).rows?.length ?? 0),
          0,
        );
        const firstError = envelopes.map(parseEnvelope).find((item) => item.error);
        await this.#audit(principal, mode, body.cypher, body.params, totalRows, Date.now() - started, firstError?.errorCode ?? null);
        return new Response(text, { headers: { "content-type": "application/json; charset=utf-8" } });
      }

      const parsed = parseEnvelope(envelope as unknown as string);
      const violation = envelopeViolation(
        { rows: parsed.rows ?? [], bytes: 0 },
        { maxRows: budget.maxRows, maxExecutionMs: budget.maxExecutionMs },
      );
      if (violation) {
        await this.#audit(principal, mode, body.cypher, body.params, parsed.rows?.length ?? 0, Date.now() - started, violation.code);
        return fail(400, violation.code, violation.message);
      }
      const bytes = new TextEncoder().encode(envelope as unknown as string).length;
      const sizeViolation = envelopeBytesViolation(bytes, this.#caps.maxEnvelopeBytes);
      if (sizeViolation) {
        await this.#audit(principal, mode, body.cypher, body.params, parsed.rows?.length ?? 0, Date.now() - started, sizeViolation.code);
        return fail(413, sizeViolation.code, sizeViolation.message);
      }
      await this.#audit(principal, mode, body.cypher, body.params, parsed.rows?.length ?? 0, Date.now() - started, parsed.errorCode ?? (parsed.error ? "Neo.DatabaseError.General.UnknownError" : null));
      return new Response(envelope as unknown as string, {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    } finally {
      db.set_statement_timeout(null);
      db.set_access_mode(false);
    }
  }

  /** The engine's own schema, as a versioned document. */
  async #schema(url: URL): Promise<Response> {
    const db = await this.#engine();
    const counts = url.searchParams.get("counts");
    db.set_statement_timeout(SCHEMA_TIMEOUT_MS);
    try {
      const document = await readSchema(
        (cypher) => parseEnvelope(db.execute(cypher, null)),
        { graph: this.#name, counts: counts === "1" || counts === "true" },
      );
      return json(document, 200, { "x-durelate-schema-version": document.version });
    } finally {
      db.set_statement_timeout(null);
    }
  }

  // --- storage operations --------------------------------------------------

  async #checkpoint(): Promise<Response> {
    const db = await this.#engine();
    const before = this.#storeBytes();
    this.#fold(db);
    return json({
      id: this.#name,
      before,
      after: this.#foldedAt,
      folded: before - this.#foldedAt,
    });
  }

  async #export(): Promise<Response> {
    const db = await this.#engine();
    this.#fold(db);
    const image = exportImage(this.ctx.storage.sql, this.#name);
    return new Response(image.bytes as unknown as BodyInit, {
      headers: {
        "content-type": "application/octet-stream",
        "x-durelate-files": String(image.files),
        "x-durelate-chunks": String(image.chunks),
      },
    });
  }

  async #import(request: Request): Promise<Response> {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const limit = Number(this.env.MAX_IMPORT_BYTES ?? 64 * 1024 * 1024);
    if (bytes.length > limit) {
      return fail(413, Codes.bodyTooLarge, `snapshot is ${bytes.length} bytes, over the limit of ${limit}`);
    }

    // Drop the engine before touching the tables it owns: a live engine would
    // write over the restored chunks. The queue makes this atomic with respect
    // to every query, so no request can be holding the handle we drop.
    if (this.#db) {
      this.#db.txCloseAll();
      this.#db = undefined;
    }
    this.#txs.clear();
    importImage(this.ctx.storage.sql, bytes, (fn) =>
      this.ctx.storage.transactionSync(fn),
    );
    this.#foldedAt = 0;
    return json({ id: this.#name, restored: bytes.length });
  }

  async #wipe(): Promise<Response> {
    this.#db = undefined;
    this.#txs.clear();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM relate_chunks`);
      this.ctx.storage.sql.exec(`DELETE FROM relate_files`);
    });
    await this.ctx.storage.deleteAll();
    // `deleteAll` drops the SQL tables too, including the audit ring; the next
    // claim recreates them.
    this.#schemaReady = false;
    this.#foldedAt = 0;
    return json({ id: this.#name, wiped: true });
  }

  // --- tokens --------------------------------------------------------------

  async #mintToken(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => ({}))) as {
      mode?: unknown;
      maxRows?: unknown;
      maxExecutionMs?: unknown;
      expiresAt?: unknown;
    };
    const mode: Mode = body.mode === "read" ? "read" : "read_write";
    const caps = this.#caps;
    const maxRows = this.#bounded(body.maxRows, caps.maxRows, "maxRows");
    const maxExecutionMs = this.#bounded(body.maxExecutionMs, caps.maxExecutionMs, "maxExecutionMs");
    if (maxRows instanceof Response) return maxRows;
    if (maxExecutionMs instanceof Response) return maxExecutionMs;

    let expiresAt: number | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null) {
      const value = Number(body.expiresAt);
      if (!Number.isFinite(value) || value <= Date.now()) {
        return fail(400, Codes.invalidRequest, "expiresAt must be a future epoch-millisecond timestamp");
      }
      expiresAt = value;
    }

    const { id, secret, token } = newDataToken();
    const record: DataToken = {
      id,
      hash: await sha256Hex(secret),
      mode,
      created_at: Date.now(),
      expires_at: expiresAt,
      ...(maxRows !== undefined ? { maxRows } : {}),
      ...(maxExecutionMs !== undefined ? { maxExecutionMs } : {}),
    };
    await this.ctx.storage.put(`${TOKEN_PREFIX}${id}`, record);
    return json(
      {
        id: `dk_${id}`,
        token,
        mode,
        created_at: record.created_at,
        expires_at: expiresAt,
        ...(maxRows !== undefined ? { maxRows } : {}),
        ...(maxExecutionMs !== undefined ? { maxExecutionMs } : {}),
        note: "the token is shown once; store it now",
      },
      201,
    );
  }

  /** A numeric cap that must not exceed the operator's ceiling. */
  #bounded(value: unknown, ceiling: number, name: string): number | undefined | Response {
    if (value === undefined || value === null) return undefined;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return fail(400, Codes.invalidRequest, `${name} must be a positive integer`);
    }
    if (parsed > ceiling) {
      return fail(
        400,
        Codes.invalidRequest,
        `${name} ${parsed} exceeds this deployment's ceiling of ${ceiling}`,
      );
    }
    return parsed;
  }

  async #listTokens(): Promise<Array<Record<string, unknown>>> {
    const stored = await this.ctx.storage.list<DataToken>({ prefix: TOKEN_PREFIX });
    return [...stored.values()]
      .map((token) => ({
        id: `dk_${token.id}`,
        mode: token.mode,
        created_at: token.created_at,
        expires_at: token.expires_at,
        ...(token.maxRows !== undefined ? { maxRows: token.maxRows } : {}),
        ...(token.maxExecutionMs !== undefined ? { maxExecutionMs: token.maxExecutionMs } : {}),
      }))
      .sort((a, b) => b.created_at - a.created_at);
  }

  async #tokenCount(): Promise<number> {
    const stored = await this.ctx.storage.list({ prefix: TOKEN_PREFIX });
    return stored.size;
  }

  async #revokeToken(rawId: string): Promise<Response> {
    const id = rawId.replace(/^dk_/, "");
    const key = `${TOKEN_PREFIX}${id}`;
    if (!(await this.ctx.storage.get(key))) {
      return fail(404, Codes.notFound, `no such data token: ${rawId}`);
    }
    await this.ctx.storage.delete(key);
    return json({ id: `dk_${id}`, revoked: true });
  }

  // --- transactions --------------------------------------------------------

  async #txBegin(request: Request, principal: Principal): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
      accessMode?: unknown;
    } | null;

    this.#sweepTransactions();
    if (this.#txs.size >= TX_MAX_OPEN) {
      return fail(
        429,
        Codes.txTooMany,
        `this graph already holds ${TX_MAX_OPEN} open transactions; commit or roll back one`,
      );
    }

    const mode = this.#resolveMode(principal, body?.accessMode);
    const budget = effectiveCaps(
      this.#caps,
      principal.kind === "data" ? principal.token : undefined,
      typeof body?.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
    );

    const db = await this.#engine();
    let wasmId: number;
    try {
      wasmId = db.tx_begin(mode === "read");
    } catch (error) {
      return fail(500, Codes.internal, String((error as Error)?.message ?? error));
    }

    this.#txSeq += 1;
    const entry: TxEntry = {
      id: txId(this.#txSeq),
      wasmId,
      mode,
      created_at: Date.now(),
      last_used: Date.now(),
      max_execution_ms: budget.maxExecutionMs,
      failed: false,
    };
    this.#txs.set(entry.id, entry);

    // A begin may carry the transaction's first statement (ADR-0237). A
    // statement that fails rolls the fresh transaction back rather than
    // leaking a pin.
    if (typeof body?.cypher === "string" && body.cypher.trim() !== "") {
      const envelope = this.#txExecute(entry, body.cypher, body.params);
      if (envelope.error) {
        db.tx_rollback(wasmId);
        this.#txs.delete(entry.id);
        await this.#audit(principal, mode, body.cypher, body.params, 0, 0, envelope.errorCode ?? null);
        // The transaction is gone: a failing begin statement rolls the fresh
        // transaction back rather than leaking its pin, so the error carries no
        // transaction block a client could try to use.
        return json(this.#errorEnvelope(envelope), 400);
      }
      await this.#audit(principal, mode, body.cypher, body.params, envelope.rows?.length ?? 0, envelope.elapsed_ms ?? 0, null);
      return json({ data: this.#v2Data(envelope), transaction: this.#txBlock(entry) }, 201);
    }

    return json({ transaction: this.#txBlock(entry) }, 201);
  }

  async #txRun(id: string, request: Request, principal: Principal): Promise<Response> {
    this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);

    const body = (await request.json().catch(() => null)) as {
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
    } | null;

    if (entry.failed) {
      return fail(400, Codes.txFailed, `transaction ${id} has failed; roll it back`);
    }

    // An empty body is the keep-alive probe: it touches the lease and runs
    // nothing, exactly as the native surface's tx routes do.
    if (!body || typeof body.cypher !== "string" || body.cypher.trim() === "") {
      entry.last_used = Date.now();
      return json({ transaction: this.#txBlock(entry) });
    }

    const budget = effectiveCaps(
      this.#caps,
      principal.kind === "data" ? principal.token : undefined,
      typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
    );
    entry.max_execution_ms = budget.maxExecutionMs;

    const envelope = this.#txExecute(entry, body.cypher, body.params);
    await this.#audit(principal, entry.mode, body.cypher, body.params, envelope.rows?.length ?? 0, envelope.elapsed_ms ?? 0, envelope.errorCode ?? (envelope.error ? Codes.txFailed : null));

    if (envelope.error) {
      // The engine refuses every later statement on a failed transaction until
      // it is rolled back; record that so commit answers honestly.
      entry.failed = true;
      return json({ ...this.#errorEnvelope(envelope), transaction: this.#txBlock(entry) }, 400);
    }
    return json({ data: this.#v2Data(envelope), transaction: this.#txBlock(entry) });
  }

  async #txCommit(id: string, request: Request, principal: Principal): Promise<Response> {
    this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);
    if (entry.failed) {
      this.#closeTransaction(entry);
      return fail(400, Codes.txFailed, `transaction ${id} has failed; roll it back`);
    }

    const body = (await request.json().catch(() => null)) as {
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
    } | null;

    const db = await this.#engine();
    if (body && typeof body.cypher === "string" && body.cypher.trim() !== "") {
      const budget = effectiveCaps(
        this.#caps,
        principal.kind === "data" ? principal.token : undefined,
        typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
      );
      entry.max_execution_ms = budget.maxExecutionMs;
      const envelope = this.#txExecute(entry, body.cypher, body.params);
      if (envelope.error) {
        this.#closeTransaction(entry);
        await this.#audit(principal, entry.mode, body.cypher, body.params, 0, envelope.elapsed_ms ?? 0, envelope.errorCode ?? null);
        return json(this.#errorEnvelope(envelope), 400);
      }
      await this.#audit(principal, entry.mode, body.cypher, body.params, envelope.rows?.length ?? 0, envelope.elapsed_ms ?? 0, null);
      const committed = db.tx_commit(entry.wasmId);
      this.#txs.delete(id);
      const result = parseEnvelope(committed);
      if (result.error) return json(this.#errorEnvelope(result), 400);
      return json({ data: this.#v2Data(envelope), bookmark: (result as { bookmark?: string }).bookmark ?? null });
    }

    const committed = parseEnvelope(db.tx_commit(entry.wasmId));
    this.#txs.delete(id);
    if (committed.error) return json(this.#errorEnvelope(committed), 400);
    return json({ bookmark: (committed as { bookmark?: string }).bookmark ?? null });
  }

  async #txRollback(id: string): Promise<Response> {
    this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);
    this.#closeTransaction(entry);
    return json({ id, rolled_back: true }, 202);
  }

  #txExecute(
    entry: TxEntry,
    statement: string,
    params: unknown,
  ): WireEnvelope {
    const db = this.#db;
    if (!db) throw new Error("durelate: transaction without an engine");
    db.txSetStatementTimeout(entry.wasmId, entry.max_execution_ms);
    const text = db.tx_execute(
      entry.wasmId,
      statement,
      params && typeof params === "object" ? JSON.stringify(params) : null,
    );
    entry.last_used = Date.now();
    return parseEnvelope(text);
  }

  #closeTransaction(entry: TxEntry): void {
    const db = this.#db;
    this.#txs.delete(entry.id);
    if (db) db.tx_rollback(entry.wasmId);
  }

  /** Expire idle transactions. There is no background reaper: every tx route
   *  sweeps, and so does the alarm. */
  #sweepTransactions(): void {
    const cutoff = Date.now() - this.#idleMs;
    for (const entry of [...this.#txs.values()]) {
      if (entry.last_used < cutoff) this.#closeTransaction(entry);
    }
  }

  get #idleMs(): number {
    const configured = Number(this.env.TX_IDLE_MS ?? TX_IDLE_MS);
    return Number.isSafeInteger(configured) && configured > 0 ? configured : TX_IDLE_MS;
  }

  #txBlock(entry: TxEntry): { id: string; expires?: string } {
    const expires = new Date(entry.last_used + this.#idleMs).toISOString();
    return { id: entry.id, expires };
  }

  #v2Data(envelope: WireEnvelope): { fields: string[]; values: unknown[][] } {
    const fields = envelope.columns ?? [];
    return {
      fields,
      values: (envelope.rows ?? []).map((row) => fields.map((field) => row[field] ?? null)),
    };
  }

  #errorEnvelope(envelope: WireEnvelope): { errors: Array<{ code: string; message: string }> } {
    return {
      errors: [
        {
          code: envelope.errorCode ?? Codes.internal,
          message: envelope.error ?? "statement failed",
        },
      ],
    };
  }

  // --- authentication ------------------------------------------------------

  async #authenticate(request: Request): Promise<Auth> {
    const header = request.headers.get("authorization") ?? "";
    const presented = /^(\w+)\s+(.+)$/.exec(header.trim());
    let token: string | null = null;
    if (presented) {
      const [, scheme, credentials] = presented as unknown as [string, string, string];
      if (scheme.toLowerCase() === "bearer") token = credentials;
      else if (scheme.toLowerCase() === "basic") {
        try {
          const decoded = atob(credentials);
          const separator = decoded.indexOf(":");
          token = separator === -1 ? decoded : decoded.slice(separator + 1);
        } catch {
          token = null;
        }
      }
    }

    const stored = await this.ctx.storage.get<string>(OWNER_KEY);
    if (!stored) return { ok: false, response: fail(409, Codes.conflict, "graph is not claimed") };
    if (!token) {
      return {
        ok: false,
        response: fail(401, Codes.unauthorized, "authorization is required", {
          "www-authenticate": 'Basic realm="durelate"',
        }),
      };
    }

    const parsed = parseToken(token);
    if (!parsed) {
      return { ok: false, response: fail(401, Codes.unauthorized, "malformed token") };
    }

    if (parsed.kind === "owner") {
      const hash = await sha256Hex(parsed.secret);
      if (!sameHash(stored, hash)) {
        return { ok: false, response: fail(401, Codes.unauthorized, "invalid token") };
      }
      return { ok: true, principal: { kind: "owner", mode: "read_write" } };
    }

    const record = await this.ctx.storage.get<DataToken>(`${TOKEN_PREFIX}${parsed.id}`);
    if (!record) {
      return { ok: false, response: fail(401, Codes.unauthorized, "invalid token") };
    }
    if (record.expires_at !== null && record.expires_at <= Date.now()) {
      return { ok: false, response: fail(401, Codes.unauthorized, "token expired") };
    }
    const hash = await sha256Hex(parsed.secret);
    if (!sameHash(record.hash, hash)) {
      return { ok: false, response: fail(401, Codes.unauthorized, "invalid token") };
    }
    return { ok: true, principal: { kind: "data", mode: record.mode, token: record } };
  }

  /** The credential's mode, narrowed — never widened — by the request. */
  #resolveMode(principal: Principal, requested: unknown): Mode {
    const asked = typeof requested === "string" ? requested.toUpperCase() : undefined;
    if (asked === "READ") return "read";
    return principal.mode;
  }

  // --- audit ---------------------------------------------------------------

  async #audit(
    principal: Principal,
    mode: Mode,
    statement: string,
    params: unknown,
    rows: number,
    elapsedMs: number,
    code: string | null,
  ): Promise<void> {
    await this.#ensureSchema();
    recordAudit(this.ctx.storage.sql, {
      principal: principal.kind === "owner" ? "owner" : `dk_${principal.token.id}`,
      mode,
      statement: statementHead(statement),
      hash: await statementHash(
        statement,
        params && typeof params === "object" ? (params as Record<string, unknown>) : undefined,
      ),
      rows,
      elapsedMs,
      code,
    });
  }

  async #ensureSchema(): Promise<void> {
    if (this.#schemaReady) return;
    this.ctx.storage.sql.exec(AUDIT_SQL);
    this.#schemaReady = true;
  }

  // --- engine lifecycle ----------------------------------------------------

  async #engine(): Promise<RelateDb> {
    if (!this.#db) {
      this.#db = await openGraph(this.ctx.storage as never, this.#name);
      this.#foldedAt = this.#storeBytes();
    }
    return this.#db;
  }

  /**
   * Bytes the store actually uses — slots the catalog names.
   *
   * `SUM(relate_files.len)` would be a lie: a freed slot keeps its bytes until
   * reclaimed, so a store that just folded a 270 KB WAL can report *more*
   * allocated bytes than before the fold.
   */
  #storeBytes(): number {
    const live = liveSlots(this.ctx.storage.sql, this.#name);
    if (live.size === 0) return 0;
    const rows = this.ctx.storage.sql
      .exec(`SELECT id, len FROM relate_files`)
      .toArray() as Array<{ id: number; len: number }>;
    let bytes = 0;
    for (const row of rows) if (live.has(Number(row.id))) bytes += Number(row.len);
    return bytes;
  }

  /** Fold when the store has grown past the budget. Cheap and idempotent:
   *  `checkpoint_if_pending` writes nothing when nothing is pending. */
  async #maybeFold(db: RelateDb): Promise<void> {
    const bytes = this.#storeBytes();
    if (bytes - this.#foldedAt >= CHECKPOINT_GROWTH_BYTES) {
      this.#fold(db);
      return;
    }
    if (bytes > this.#foldedAt) await this.#armFold();
  }

  /** Fold the WAL, then reclaim the slots the fold freed. */
  #fold(db: RelateDb): void {
    db.checkpoint();
    reclaim(this.ctx.storage.sql, this.#name);
    this.#foldedAt = this.#storeBytes();
  }

  /** Ask for a fold after the interval, unless one is already scheduled. */
  async #armFold(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null && existing > Date.now()) return;
    await this.ctx.storage.setAlarm(Date.now() + CHECKPOINT_INTERVAL_MS);
  }

  /**
   * The alarm is the wasm build's stand-in for the background checkpoint
   * thread it does not have: it folds an idle graph's WAL, expires idle
   * transactions, and re-arms only if there is still something to do.
   */
  async alarm(): Promise<void> {
    await this.#serialize(async () => {
      this.#sweepTransactions();
      if (!this.#db) return;
      if (this.#storeBytes() > this.#foldedAt) {
        this.#fold(this.#db);
      }
      if (this.#storeBytes() > this.#foldedAt) await this.#armFold();
    });
  }

  get #caps() {
    return capsFromEnv(this.env);
  }
}
