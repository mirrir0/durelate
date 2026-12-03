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
import type { Env } from "./env.ts";
import { openEngine } from "./engines/index.ts";
import {
  FederationError,
  HOP_HEADER,
  diffRelation,
  isLinkName,
  namespaceFor,
  noChanges,
  referencedRelations,
  type Link,
} from "./federation.ts";
import type { RelationRows } from "./engines/types.ts";
import {
  DEFAULT_ENGINE,
  isEngineKind,
  type EngineKind,
  type EngineResult,
  type GraphEngine,
} from "./engines/types.ts";
import { isGraphId, newDataToken, parseToken, sameHash, sha256Bytes, sha256Hex, txId } from "./ids.ts";
import { isValidGraphName } from "./relate.ts";
import { isWasmTrap } from "./relate-wasm/trap.js";
import { Codes, envelopeJson, envelopeOf, fail, json } from "./wire.ts";

const OWNER_KEY = "owner_token_hash";
const TOKEN_PREFIX = "token:";

/**
 * Which engine a graph was created with.
 *
 * Stored in the object rather than read from D1: the object must be able to
 * answer a statement when the registry is unreachable, and a graph whose
 * engine lived only in D1 would be a graph that stops working when D1 does.
 */
const ENGINE_KEY = "engine";

/**
 * The token this object's quack server expects from a peer.
 *
 * Generated once and kept in the object: a peer needs it to attach, and rotating
 * it would silently break every existing link. It is not a durelate credential —
 * it never leaves the quack protocol, and the server checks it inside the
 * protocol rather than at the boundary.
 */
const QUACK_TOKEN_KEY = "quack_token";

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

/**
 * How long one peer call may take.
 *
 * A federated read runs while this object holds its own queue, so a peer that
 * does not answer is a database that stops answering. The timeout is what makes
 * that a failed statement instead of a wedged object.
 */
const LINK_TIMEOUT_MS = 10_000;

/** The default row cap for one federated relation fetch. */
const LINK_MAX_ROWS = 10_000;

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
  /** The engine's own handle: a wasm id for Relate, a savepoint for SQLite. */
  engineTx: string;
  mode: Mode;
  created_at: number;
  last_used: number;
  max_execution_ms: number;
  failed: boolean;
}

type Auth = { ok: true; principal: Principal } | { ok: false; response: Response };

/** A relation the host loaded for a statement, and where it came from. */
interface LoadedRelation {
  alias: string;
  link: Link;
  relation: RelationRows;
}

export class Graph extends DurableObject<Env> {
  #engine?: GraphEngine;
  #engineKind?: EngineKind;
  #foldedAt = 0;
  /** The one queue every engine-touching request runs on. */
  #queue: Promise<unknown> = Promise.resolve();
  #txs = new Map<string, TxEntry>();
  /**
   * Mounted peers, by alias. In memory on purpose: a mount is a handle on
   * another object, and an object that restarts has to be told to mount again.
   * `base` is the hash of the bytes it was mounted from — the compare-and-swap
   * that stops a write-back from overwriting someone else's work.
   */
  #mounts = new Map<string, { peer: string; base: string; writable: boolean }>();
  /**
   * Live peers, by alias. Also in memory, and for a stronger reason than a
   * mount: a link holds the peer's credential and is only meaningful while the
   * peer is reachable. Nothing about it is written down.
   */
  #links = new Map<string, Link>();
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
      const { tokenHash, engine } = (await request.json()) as { tokenHash: string; engine?: unknown };
      const existing = await this.ctx.storage.get<string>(OWNER_KEY);
      if (existing && !sameHash(existing, tokenHash)) {
        return fail(409, Codes.graphExists, "graph already claimed");
      }
      if (!existing) await this.ctx.storage.put(OWNER_KEY, tokenHash);

      // The engine is chosen once. It decides the store's format, the dialect
      // the graph speaks and the snapshot it exports, so changing it later is a
      // new graph, not an update.
      if (engine !== undefined && !isEngineKind(engine)) {
        return fail(400, Codes.invalidRequest, "engine must be one of relate, pglite, sqlite");
      }
      const recorded = await this.ctx.storage.get<EngineKind>(ENGINE_KEY);
      if (recorded && engine !== undefined && recorded !== engine) {
        return fail(409, Codes.graphExists, `graph already uses the ${recorded} engine`);
      }
      const kind = recorded ?? (engine as EngineKind | undefined) ?? DEFAULT_ENGINE;
      if (!recorded) await this.ctx.storage.put(ENGINE_KEY, kind);

      await this.#ensureSchema();
      return json({ id: this.#name, claimed: true, engine: kind });
    }

    if (!isValidGraphName(this.#name)) {
      return fail(400, Codes.invalidRequest, "invalid graph id");
    }

    // Quack authenticates inside its own protocol, so this route is deliberately
    // not behind the graph's credentials: a peer presents the quack token, and a
    // wrong one is refused by the server in the protocol's own vocabulary. The
    // body is opaque here — nothing above the extension parses it.
    if (url.pathname === "/quack") {
      if (request.method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      return await this.#quack(request);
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
        this.#engine = undefined;
        this.ctx.abort(`${this.#engineKind ?? "graph"} engine trapped`);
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
      const engine = await this.#openEngine();
      return json({
        id: this.#name,
        bytes: engine.storageBytes(),
        folded_bytes: this.#foldedAt,
        engine: engine.descriptor,
        ready: true,
        tokens: await this.#tokenCount(),
        transactions: this.#txs.size,
        audit_entries: auditCount(this.ctx.storage.sql),
        // What the presented credential may do. A peer that links this graph
        // has to know before it tries to write: finding out from a failed
        // statement, halfway through a batch, is the wrong place to learn it.
        writable: principal.kind === "owner" || principal.mode === "read_write",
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
      // A data token may export: the snapshot is the same data `SELECT *` would
      // return, so refusing here would protect nothing and would make one
      // database unable to mount another with a read credential.
      return await this.#export();
    }

    if (path === "/import") {
      if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return await this.#import(request);
    }

    if (path === "/attach") {
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      if (method === "POST") return await this.#attach(request);
      if (method === "GET") {
        const engine = await this.#openEngine();
        return json({
          id: this.#name,
          attached: engine.attached?.() ?? [],
          mounts: [...this.#mounts.entries()].map(([alias, mount]) => ({
            alias,
            peer: mount.peer,
            writable: mount.writable,
          })),
        });
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path.startsWith("/attach/")) {
      const rest = path.slice("/attach/".length).split("/");
      const alias = rest[0] ?? "";
      if (rest.length === 2 && rest[1] === "flush" && method === "POST") {
        return await this.#flush(alias, request, principal);
      }
      if (rest.length === 1 && method === "DELETE") {
        if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
        return await this.#detach(alias);
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path === "/federate") {
      if (method === "POST") return await this.#link(request, principal);
      if (method === "GET") {
        return json({
          id: this.#name,
          links: [...this.#links.entries()].map(([alias, link]) => ({
            alias,
            peer: link.peer,
            engine: link.engine,
            max_rows: link.maxRows,
            writable: link.writable,
            reads: link.reads,
          })),
        });
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path.startsWith("/federate/")) {
      const rest = path.slice("/federate/".length).split("/");
      const alias = rest[0] ?? "";
      if (rest.length === 1 && method === "DELETE") return await this.#unlink(alias, principal);
      if (rest.length === 2 && rest[1] === "apply" && method === "POST") {
        return await this.#apply(alias, request, principal);
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path === "/peer") {
      if (method === "POST") return await this.#peerAttach(request, principal);
      if (method === "GET") {
        const engine = await this.#openEngine();
        return json({ id: this.#name, peers: engine.peers?.() ?? [], quack: engine.descriptor.quack });
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path.startsWith("/peer/")) {
      const rest = path.slice("/peer/".length).split("/");
      const alias = decodeURIComponent(rest[0] ?? "");
      if (rest.length === 1 && method === "DELETE") return await this.#peerDetach(alias, principal);
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    if (path === "/quack/token") {
      if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
      if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
      return json({ id: this.#name, token: await this.#quackToken() });
    }

    if (path.startsWith("/relation/")) {
      const rest = path.slice("/relation/".length).split("/");
      const name = decodeURIComponent(rest[0] ?? "");
      if (rest.length === 1) {
        if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return await this.#relation(name, url, principal);
      }
      if (rest.length === 2 && rest[1] === "apply") {
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return await this.#relationApply(name, request, principal);
      }
      return fail(405, Codes.methodNotAllowed, "method not allowed");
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

  /**
   * One route for both dialects.
   *
   * `statement` is the neutral name; `cypher` is accepted because that is what
   * every existing client and every earlier durelate sends. The dialect itself
   * is the *graph's*, recorded at creation — a client may assert it and be
   * told it is wrong, but it cannot pick it.
   */
  async #statement(request: Request, principal: Principal, script: boolean): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      statement?: unknown;
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
      accessMode?: unknown;
      dialect?: unknown;
      rows?: unknown;
    } | null;

    const statement = typeof body?.statement === "string" ? body.statement : body?.cypher;
    if (!body || typeof statement !== "string" || statement.trim() === "") {
      return fail(400, Codes.invalidRequest, "statement is required");
    }

    const engine = await this.#openEngine();
    if (body.dialect !== undefined) {
      const asked = String(body.dialect);
      if (asked !== engine.descriptor.dialect) {
        return fail(
          400,
          Codes.invalidRequest,
          `this graph speaks ${engine.descriptor.dialect}, not ${asked}`,
        );
      }
    }

    const params = body.params && typeof body.params === "object" ? JSON.stringify(body.params) : null;
    const mode = this.#resolveMode(principal, body.accessMode);
    const budget = effectiveCaps(
      this.#caps,
      principal.kind === "data" ? principal.token : undefined,
      typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
    );

    const started = Date.now();
    const options = { maxExecutionMs: budget.maxExecutionMs, readOnly: mode === "read" };
    /** The relations this statement loaded from peers, so their writes can go home. */
    let loaded: LoadedRelation[] = [];

    // A batch: one statement, one parameter array per row. The shape a peer
    // sends when it applies a write-back, and the shape a caller can use to
    // insert a thousand rows without a thousand requests.
    if (Array.isArray(body?.rows)) {
      return await this.#batch(engine, statement, body.rows, options, mode, principal, started, body.params);
    }

    // Refresh the linked peers this statement mentions. Before it runs, because
    // an engine cannot await: what the statement reads is what each peer had
    // when the statement started.
    if (request.headers.get(HOP_HEADER) !== null) {
      // A peer asked us. Fanning out again would make a chain of objects each
      // holding its own queue waiting on the next — the deadlock this host
      // refuses to have. One hop is a federation; two is a cycle waiting to
      // happen.
      const linked = referencedRelations(statement, new Set(this.#links.keys()));
      if (linked.length > 0) {
        return fail(
          400,
          Codes.invalidRequest,
          `this graph is answering a federated call and cannot federate further ` +
            `(${linked.map((ref) => ref.alias).join(", ")})`,
        );
      }
    } else {
      try {
        loaded = await this.#resolveLinks(engine, statement);
      } catch (error) {
        if (error instanceof FederationError) {
          await this.#audit(principal, mode, statement, body.params, 0, Date.now() - started, error.code);
          return fail(400, error.code, error.message);
        }
        return fail(400, Codes.invalidRequest, String((error as Error)?.message ?? error));
      }
    }

    let results: EngineResult[];
    try {
      results = script
        ? await engine.script(statement, params, options)
        : [await engine.query(statement, params, options)];
    } catch (error) {
      // A bad `params` shape is the client's, not the graph's.
      return fail(400, Codes.invalidRequest, String((error as Error)?.message ?? error));
    }
    // A write to a linked relation happened in the in-memory catalog; the peer
    // that owns those rows has not seen it yet. That happens here, after the
    // statement, because there is nowhere during it to await.
    if (loaded.length > 0 && mode === "read_write") {
      try {
        await this.#applyLinks(engine, loaded);
      } catch (error) {
        await this.#audit(principal, mode, statement, body.params, 0, Date.now() - started, Codes.invalidRequest);
        return fail(
          502,
          Codes.invalidRequest,
          `the statement ran, but the write to a linked database did not land: ${String((error as Error)?.message ?? error)}`,
        );
      }
    }
    await this.#maybeFold(engine);

    const text = script ? JSON.stringify(results.map(envelopeOf)) : envelopeJson(results[0]!);
    const bytes = new TextEncoder().encode(text).length;
    const totalRows = results.reduce((sum, result) => sum + result.rows.length, 0);
    const failed = results.find((result) => result.error)?.error ?? null;

    if (script) {
      const violation = envelopeBytesViolation(bytes, this.#caps.maxEnvelopeBytes);
      if (violation) {
        await this.#audit(principal, mode, statement, body.params, totalRows, Date.now() - started, violation.code);
        return fail(413, violation.code, violation.message);
      }
      await this.#audit(principal, mode, statement, body.params, totalRows, Date.now() - started, failed?.code ?? null);
      return new Response(text, { headers: { "content-type": "application/json; charset=utf-8" } });
    }

    const result = results[0]!;
    const violation = envelopeViolation(
      { rows: result.rows, bytes: 0 },
      { maxRows: budget.maxRows, maxExecutionMs: budget.maxExecutionMs },
    );
    if (violation) {
      await this.#audit(principal, mode, statement, body.params, result.rows.length, Date.now() - started, violation.code);
      return fail(400, violation.code, violation.message);
    }
    const sizeViolation = envelopeBytesViolation(bytes, this.#caps.maxEnvelopeBytes);
    if (sizeViolation) {
      await this.#audit(principal, mode, statement, body.params, result.rows.length, Date.now() - started, sizeViolation.code);
      return fail(413, sizeViolation.code, sizeViolation.message);
    }
    await this.#audit(principal, mode, statement, body.params, result.rows.length, Date.now() - started, failed?.code ?? null);
    return new Response(text, { headers: { "content-type": "application/json; charset=utf-8" } });
  }

  /**
   * One statement, applied once per row.
   *
   * Inside a transaction where the engine has one, so a write-back is all or
   * nothing on the peer: half a federation applied is worse than none, because
   * the caller cannot tell which half. An engine whose storage refuses
   * transactions applies the rows in order and says so in the answer.
   */
  async #batch(
    engine: GraphEngine,
    statement: string,
    rows: unknown[],
    options: { maxExecutionMs: number; readOnly: boolean },
    mode: Mode,
    principal: Principal,
    started: number,
    params: unknown,
  ): Promise<Response> {
    let applied = 0;
    let failure: { code: string; message: string } | null = null;

    if (rows.length > 0) {
      if (engine.descriptor.transactions) {
        const txId = await engine.txBegin(options.readOnly, options.maxExecutionMs);
        try {
          for (const row of rows) {
            const result = await engine.txQuery(txId, statement, JSON.stringify(row));
            if (result.error) {
              failure = result.error;
              break;
            }
            applied += 1;
          }
          if (failure) await engine.txRollback(txId);
          else {
            const committed = await engine.txCommit(txId);
            if (committed.error) failure = committed.error;
          }
        } catch (error) {
          await engine.txRollback(txId).catch(() => undefined);
          failure = { code: Codes.invalidRequest, message: String((error as Error)?.message ?? error) };
        }
      } else {
        for (const row of rows) {
          const result = await engine.query(statement, JSON.stringify(row), options);
          if (result.error) {
            failure = result.error;
            break;
          }
          applied += 1;
        }
      }
    }
    await this.#maybeFold(engine);
    await this.#audit(principal, mode, statement, params, applied, Date.now() - started, failure?.code ?? null);

    if (failure) return fail(400, failure.code, failure.message);
    return json({
      id: this.#name,
      applied,
      atomic: engine.descriptor.transactions,
      rows: [{ applied }],
    });
  }

  /** The engine's own schema, as a versioned document. */
  async #schema(url: URL): Promise<Response> {
    const engine = await this.#openEngine();
    const counts = url.searchParams.get("counts");
    const document = await engine.schema({
      graph: this.#name,
      counts: counts === "1" || counts === "true",
    });
    return json(document, 200, { "x-durelate-schema-version": document.version });
  }

  // --- storage operations --------------------------------------------------

  async #checkpoint(): Promise<Response> {
    const engine = await this.#openEngine();
    const before = await engine.storageBytes();
    await engine.checkpoint();
    this.#foldedAt = await engine.storageBytes();
    return json({
      id: this.#name,
      before,
      after: this.#foldedAt,
      folded: before - this.#foldedAt,
    });
  }

  /**
   * The engine's snapshot body, byte for byte.
   *
   * The host does not read it: `DRLI1` is Relate's, `SQLITE1` is SQLite's, and
   * a format the host does not understand is still a format it can archive and
   * hand back. That is what makes a new engine a plugin rather than a
   * migration.
   */
  async #export(): Promise<Response> {
    const engine = await this.#openEngine();
    const bytes = await engine.exportImage();
    return new Response(bytes as unknown as BodyInit, {
      headers: {
        "content-type": "application/octet-stream",
        "x-durelate-format": engine.descriptor.snapshotFormat,
        "x-durelate-bytes": String(bytes.length),
      },
    });
  }

  async #import(request: Request): Promise<Response> {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const limit = Number(this.env.MAX_IMPORT_BYTES ?? 64 * 1024 * 1024);
    if (bytes.length > limit) {
      return fail(413, Codes.bodyTooLarge, `snapshot is ${bytes.length} bytes, over the limit of ${limit}`);
    }

    // Drop the engine before touching the bytes it owns: a live handle would
    // write over the restored data. The queue makes this atomic with respect
    // to every query, so no request can be holding the handle we drop.
    const engine = await this.#openEngine();

    // Compare-and-swap: a peer writing back says which bytes it mounted, and a
    // store that has moved on refuses rather than losing what it did in the
    // meantime. Only a caller that names a base can be checked; a plain import
    // is a deliberate replacement.
    const ifUnchanged = request.headers.get("x-durelate-if-unchanged");
    if (ifUnchanged) {
      const current = await sha256Bytes(await engine.exportImage());
      if (current !== ifUnchanged) {
        return fail(
          409,
          Codes.conflict,
          "the store changed since it was mounted; re-attach and replay the writes",
        );
      }
    }

    const format = engine.descriptor.snapshotFormat;
    if (engine.descriptor.restore === "restart") {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot restore in place: its wasm memory is not ` +
          `released by close, and a second instance does not fit in the object. Export the ` +
          `snapshot and load it into a new graph`,
      );
    }
    await engine.close();
    this.#engine = undefined;
    this.#txs.clear();
    try {
      await engine.importImage(bytes);
    } catch (error) {
      return fail(400, Codes.invalidRequest, String((error as Error)?.message ?? error));
    }
    this.#foldedAt = 0;

    return json({ id: this.#name, restored: bytes.length, format });
  }

  async #wipe(): Promise<Response> {
    await this.#engine?.close();
    this.#engine = undefined;
    this.#txs.clear();
    this.#mounts.clear();
    this.#links.clear();

    // `deleteAll` drops the engine's tables and the audit ring together — and
    // the credentials, which must survive: a wipe empties the *data*, not the
    // graph. Capture them, wipe, put them back, so the caller's token still
    // works and no second claim can take the object over.
    const owner = await this.ctx.storage.get<string>(OWNER_KEY);
    const tokens = await this.ctx.storage.list<string>({ prefix: TOKEN_PREFIX });

    await this.ctx.storage.deleteAll();

    if (owner) await this.ctx.storage.put(OWNER_KEY, owner);
    for (const [key, value] of tokens) await this.ctx.storage.put(key, value);

    this.#schemaReady = false;
    this.#foldedAt = 0;
    await this.#ensureSchema();
    return json({ id: this.#name, wiped: true });
  }

  /**
   * Mount a peer's snapshot, by id, using a credential for the peer.
   *
   * The host does the reaching. DuckDB has no network and must not get one: the
   * object fetches the peer's exported bytes and hands them to the engine as a
   * file, so "two databases talking" is an egress decision made in the same
   * place every other egress decision is made.
   *
   * The peer must be in this object's namespace, which in production means the
   * same engine family. That is not a limitation of the wire but of the binding:
   * an object is given the namespace that hosts it, and nothing else.
   */
  // --- federation ----------------------------------------------------------

  /**
   * Link a live peer.
   *
   * A link is not a mount: it copies nothing, so there is no snapshot to fetch,
   * no hash to compare and no write-back to conflict. What it needs instead is
   * the peer's own credential, held in memory for as long as the link lasts —
   * this object will use it to read rows and to apply writes, and it never
   * writes it down.
   */
  async #link(request: Request, principal: Principal): Promise<Response> {
    if (principal.kind === "data" && principal.mode !== "read_write") {
      return fail(403, Codes.forbidden, "a read-only credential cannot link a peer for writing");
    }
    const body = (await request.json().catch(() => null)) as {
      peer?: unknown;
      engine?: unknown;
      token?: unknown;
      as?: unknown;
      maxRows?: unknown;
    } | null;

    const peer = typeof body?.peer === "string" ? body.peer : "";
    const token = typeof body?.token === "string" ? body.token : "";
    if (!isGraphId(peer)) return fail(400, Codes.invalidRequest, "peer must be a database id");
    if (token === "") return fail(400, Codes.invalidRequest, "token is required: a credential for the peer");
    if (peer === this.#name) return fail(400, Codes.invalidRequest, "a database cannot link itself");

    if (typeof body?.engine !== "string" || !isEngineKind(body.engine)) {
      return fail(
        400,
        Codes.invalidRequest,
        "engine is required: which engine hosts the peer, so the object knows which namespace to reach",
      );
    }
    const engineKind = body.engine;

    const requested = typeof body?.as === "string" && body.as !== "" ? body.as : peer;
    if (!isLinkName(requested)) {
      return fail(
        400,
        Codes.invalidRequest,
        "as must be a SQL identifier: a letter or underscore, then letters, digits or underscores",
      );
    }
    const alias = requested.toLowerCase();
    if (this.#links.has(alias)) return fail(409, Codes.conflict, `${alias} is already linked`);
    if (this.#mounts.has(alias)) return fail(409, Codes.conflict, `${alias} is already mounted`);

    const engine = await this.#openEngine();
    if (!engine.descriptor.federate || !engine.catalog || !engine.load) {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot join across live peers: it has one catalog and no ATTACH`,
      );
    }

    const namespace = namespaceFor(this.env, engineKind);
    if (!namespace) {
      return fail(
        501,
        Codes.txUnsupported,
        `this object was given no namespace for the ${engineKind} engine, so it cannot reach a peer there`,
      );
    }

    // A credential that does not open the peer is refused now rather than at the
    // first statement, when the message would be about a table that is missing.
    const response = await this.#peerCall(namespace, peer, "/info", { headers: { authorization: `Bearer ${token}` } });
    if (!response.ok) {
      return fail(
        response.status === 401 || response.status === 403 ? 403 : response.status,
        Codes.invalidRequest,
        `the peer refused its credential: ${(await response.text()).slice(0, 200)}`,
      );
    }
    const info = (await response.json()) as { engine?: { kind?: string }; writable?: boolean };
    if (info.engine?.kind && info.engine.kind !== engineKind) {
      return fail(
        400,
        Codes.invalidRequest,
        `the peer is a ${info.engine.kind} database, not ${engineKind}`,
      );
    }

    const maxRows =
      typeof body?.maxRows === "number" && Number.isFinite(body.maxRows) && body.maxRows > 0
        ? Math.min(Math.floor(body.maxRows), this.#caps.maxRows)
        : this.#caps.maxRows;

    this.#links.set(alias, {
      peer,
      engine: engineKind,
      token,
      maxRows,
      reads: 0,
      // A read credential can be linked — reading a peer is what it is for —
      // but a write through the link would only be refused by the peer later.
      writable: info.writable !== false,
    });
    await engine.catalog(alias);
    return json({
      id: this.#name,
      peer,
      engine: engineKind,
      linked: alias,
      max_rows: maxRows,
      // Not the token: the link holds it, and nothing that leaves this object
      // echoes a credential back.
      note: "read `alias.relation` in a statement; write with POST /federate/:alias/apply",
    });
  }

  /** Unlink a peer and drop the catalog the host built for it. */
  async #unlink(alias: string, principal: Principal): Promise<Response> {
    if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
    const name = alias.toLowerCase();
    const link = this.#links.get(name);
    if (!link) return fail(404, Codes.notFound, `no linked database named ${name}`);
    const engine = await this.#openEngine();
    await engine.unload?.(name);
    this.#links.delete(name);
    return json({ id: this.#name, unlinked: name, peer: link.peer });
  }

  /**
   * A relation's rows, for a peer that is joining them.
   *
   * Any credential that can read may fetch one: the rows are the same rows the
   * caller could get with `SELECT *`, so refusing here would protect nothing.
   */
  async #relation(name: string, url: URL, _principal: Principal): Promise<Response> {
    const engine = await this.#openEngine();
    if (!engine.relation) {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot publish a relation: it has no rows to hand out`,
      );
    }
    if (!isLinkName(name)) return fail(400, Codes.invalidRequest, "relation must be an identifier");
    const asked = Number(url.searchParams.get("limit") ?? this.#caps.maxRows);
    const limit = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), this.#caps.maxRows) : this.#caps.maxRows;
    try {
      const relation = await engine.relation(name, { limit });
      return json(relation);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      return fail(/no (table|relation|label)/i.test(message) ? 404 : 400, Codes.invalidRequest, message);
    }
  }

  /**
   * Apply a change set to this database's own relation.
   *
   * The peer's half of a federated write. The caller worked out what changed and
   * sends only that, so a column it never mentioned is not blanked — and this
   * engine, which is the only thing that knows its dialect, turns the change set
   * into its own statements. A graph turns "one row changed" into `MATCH … SET`.
   */
  async #relationApply(name: string, request: Request, principal: Principal): Promise<Response> {
    if (principal.kind === "data" && principal.mode !== "read_write") {
      return fail(403, Codes.forbidden, "a read-only credential cannot write to a relation");
    }
    const engine = await this.#openEngine();
    if (!engine.apply) {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot apply a change set: it has no write path of its own`,
      );
    }
    if (!isLinkName(name)) return fail(400, Codes.invalidRequest, "relation must be an identifier");

    const body = (await request.json().catch(() => null)) as {
      columns?: unknown;
      key?: unknown;
      added?: unknown;
      removed?: unknown;
      changed?: unknown;
    } | null;
    const columns = body?.columns;
    const key = body?.key;
    if (!Array.isArray(columns) || !Array.isArray(key)) {
      return fail(400, Codes.invalidRequest, "columns and key are required");
    }
    const rows = (value: unknown): unknown[][] => (Array.isArray(value) ? (value as unknown[][]) : []);
    const changes = { added: rows(body?.added), removed: rows(body?.removed), changed: rows(body?.changed) };

    const started = Date.now();
    try {
      const applied = await engine.apply(name, columns as never, key as string[], changes);
      const summary = `${name}: +${applied.added} ~${applied.changed} -${applied.removed}`;
      await this.#audit(principal, "read_write", summary, null, applied.added + applied.changed, Date.now() - started, null);
      return json({ id: this.#name, relation: name, ...applied });
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      await this.#audit(principal, "read_write", `${name}: failed`, null, 0, Date.now() - started, Codes.invalidRequest);
      return fail(400, Codes.invalidRequest, message);
    }
  }

  /**
   * Write rows to a linked peer.
   *
   * The one thing a federated relation cannot do is be written through: the
   * relation is a table this object loaded, not a file the engine owns, so an
   * `INSERT` into it would have nowhere to go. This is the honest alternative —
   * the statement and the rows travel to the peer that owns them, and the peer
   * runs the statement once per row inside one transaction.
   */
  async #apply(alias: string, request: Request, principal: Principal): Promise<Response> {
    if (principal.kind === "data" && principal.mode !== "read_write") {
      return fail(403, Codes.forbidden, "a read-only credential cannot write to a linked peer");
    }
    const body = (await request.json().catch(() => null)) as {
      statement?: unknown;
      rows?: unknown;
      params?: unknown;
    } | null;
    const statement = typeof body?.statement === "string" ? body.statement : "";
    if (statement.trim() === "") return fail(400, Codes.invalidRequest, "statement is required");
    if (!Array.isArray(body?.rows)) return fail(400, Codes.invalidRequest, "rows must be an array of parameter arrays");

    const link = this.#links.get(alias.toLowerCase());
    if (!link) return fail(404, Codes.notFound, `no linked database named ${alias}`);
    if (!link.writable) {
      return fail(
        403,
        Codes.forbidden,
        `${alias} was linked with a read-only credential, so nothing may be written through it`,
      );
    }
    const namespace = namespaceFor(this.env, link.engine);
    if (!namespace) return fail(501, Codes.txUnsupported, `no namespace for the ${link.engine} engine`);

    const response = await this.#peerCall(namespace, link.peer, "/script", {
      method: "POST",
      headers: { authorization: `Bearer ${link.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        statement,
        rows: body.rows,
        ...(body.params && typeof body.params === "object" ? { params: body.params } : {}),
      }),
    });
    const text = await response.text();
    if (!response.ok) {
      return fail(response.status, Codes.invalidRequest, `the peer refused the write: ${text.slice(0, 512)}`);
    }
    return new Response(text, { status: response.status, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  /** One call to a peer object, with the timeout that keeps this queue moving. */
  #peerCall(
    namespace: DurableObjectNamespace,
    peer: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    return namespace.get(namespace.idFromName(peer)).fetch(`https://graph.internal${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), [HOP_HEADER]: "1" },
      signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
    });
  }

  /**
   * Refresh every federated relation a statement mentions.
   *
   * Before the statement, not during it: an engine cannot await, and a link is
   * an HTTP call. So the statement reads what the peer had when the statement
   * started, which is the strongest guarantee available without a distributed
   * transaction — and the honest name for it is "read committed at statement
   * start", not "a copy".
   */
  async #resolveLinks(engine: GraphEngine, statement: string): Promise<LoadedRelation[]> {
    const loaded: LoadedRelation[] = [];
    if (!engine.descriptor.federate || this.#links.size === 0) return loaded;
    if (!engine.catalog || !engine.load) return loaded;
    for (const ref of referencedRelations(statement, new Set(this.#links.keys()))) {
      const link = this.#links.get(ref.alias)!;
      const namespace = namespaceFor(this.env, link.engine);
      if (!namespace) {
        throw new FederationError(
          Codes.txUnsupported,
          `${ref.alias} is linked to the ${link.engine} engine, and this object has no namespace for it`,
        );
      }
      const response = await this.#peerCall(
        namespace,
        link.peer,
        `/relation/${encodeURIComponent(ref.relation)}?limit=${link.maxRows}`,
        { headers: { authorization: `Bearer ${link.token}` } },
      );
      if (!response.ok) {
        throw new FederationError(
          Codes.invalidRequest,
          `${ref.alias}.${ref.relation}: the peer answered ${response.status}: ${(await response.text()).slice(0, 300)}`,
        );
      }
      const relation = (await response.json()) as RelationRows;
      link.reads += 1;
      await engine.load(ref.alias, relation);
      loaded.push({ alias: ref.alias, link, relation });
    }
    return loaded;
  }

  /**
   * Write back what the statement changed, to the databases that own it.
   *
   * This is the half that makes a federated relation writable with SQL. DuckDB
   * runs a statement to completion inside wasm and cannot await from there, so
   * the write cannot happen during execution — it happens here, as the
   * difference between the rows that were loaded and the rows that are there
   * now, applied to each owner in its own dialect.
   *
   * The peer is told what changed, not what the result should be: it applies
   * inserts, updates and deletes to rows it already has, so a column the caller
   * did not mention is not blanked.
   */
  async #applyLinks(engine: GraphEngine, loaded: LoadedRelation[]): Promise<void> {
    if (loaded.length === 0 || !engine.loaded) return;
    for (const { alias, link, relation: before } of loaded) {
      const after = await engine.loaded(alias, before);

      // No key, no identity, no diff: a relation without one is readable and
      // not writable. But the write already happened — locally, in a table this
      // database does not own — so staying quiet would leave the caller holding
      // a success for a write that never reached anyone.
      if (before.key.length === 0) {
        if (JSON.stringify(before.rows) === JSON.stringify(after)) continue;
        throw new FederationError(
          Codes.invalidRequest,
          `${alias}.${before.name} has no primary key, so it cannot be written through a link: ` +
            `the change was made here and cannot be sent on`,
        );
      }

      const changes = diffRelation(before, { ...before, rows: after });
      if (!changes || noChanges(changes)) continue;

      const namespace = namespaceFor(this.env, link.engine);
      if (!namespace) {
        throw new FederationError(
          Codes.txUnsupported,
          `${alias} is linked to the ${link.engine} engine, and this object has no namespace for it`,
        );
      }
      const response = await this.#peerCall(
        namespace,
        link.peer,
        `/relation/${encodeURIComponent(before.name)}/apply`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${link.token}`, "content-type": "application/json" },
          body: JSON.stringify({ columns: before.columns, key: before.key, ...changes }),
        },
      );
      if (!response.ok) {
        throw new FederationError(
          Codes.invalidRequest,
          `${alias}.${before.name}: the peer refused the write (${response.status}): ` +
            `${(await response.text()).slice(0, 300)}`,
        );
      }
    }
  }

  // --- peers (quack) -------------------------------------------------------

  /**
   * Answer one quack request.
   *
   * The body is the protocol; nothing here reads it. The token is the object's
   * own, and the server inside the extension compares it with what the peer
   * presented, so a wrong token is refused in the protocol's vocabulary.
   */
  async #quack(request: Request): Promise<Response> {
    const engine = await this.#openEngine();
    if (!engine.descriptor.quack || !engine.quackHandle) {
      return fail(501, Codes.methodNotAllowed, `the ${engine.descriptor.kind} engine cannot serve quack`);
    }
    const body = new Uint8Array(await request.arrayBuffer());
    const peer = request.headers.get("cf-connecting-ip") ?? "unknown";
    const response = await engine.quackHandle(body, peer, await this.#quackToken());
    return new Response(response, {
      status: 200,
      headers: { "content-type": "application/vnd.duckdb" },
    });
  }

  /** The token this object's quack server expects. Generated once, then stable. */
  async #quackToken(): Promise<string> {
    const stored = await this.ctx.storage.get<string>(QUACK_TOKEN_KEY);
    if (stored) return stored;
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    const token = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    await this.ctx.storage.put(QUACK_TOKEN_KEY, token);
    return token;
  }

  /**
   * Attach another database as a live catalog over quack.
   *
   * A link, not a mount: nothing is copied, and nothing is written back. The
   * peer's catalog answers the statements, so a write here is a write there.
   */
  async #peerAttach(request: Request, principal: Principal): Promise<Response> {
    if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
    const engine = await this.#openEngine();
    if (!engine.peerAttach && !engine.peerCypher) {
      return fail(501, Codes.methodNotAllowed, `the ${engine.descriptor.kind} engine has no peers`);
    }
    const body = (await request.json()) as {
      alias?: unknown;
      url?: unknown;
      token?: unknown;
      headers?: unknown;
    };
    const alias = typeof body.alias === "string" ? body.alias : "";
    const url = typeof body.url === "string" ? body.url : "";
    const token = typeof body.token === "string" ? body.token : "";
    const headers: Record<string, string> = {};
    if (body.headers && typeof body.headers === "object") {
      for (const [name, value] of Object.entries(body.headers as Record<string, unknown>)) {
        if (typeof value === "string") headers[name] = value;
      }
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
      return fail(400, Codes.invalidRequest, "alias must be a SQL identifier");
    }
    if (token.length < 4) return fail(400, Codes.invalidRequest, "token is required");

    // The scheme says which protocol. `quack:` is another DuckDB's own catalog;
    // `http(s)://` is a graph this database may run Cypher against. Both are a
    // peer in the same sense — a live database this object can reach — and
    // neither copies anything.
    if (url.startsWith("quack:")) {
      if (!engine.peerAttach) {
        return fail(501, Codes.methodNotAllowed, `the ${engine.descriptor.kind} engine cannot attach a peer`);
      }
      try {
        await engine.peerAttach(alias, url, token, headers);
      } catch (error) {
        return fail(502, Codes.notFound, String((error as Error)?.message ?? error));
      }
      return json({ id: this.#name, alias, url, kind: "quack" });
    }
    if (/^https?:\/\//.test(url)) {
      if (!engine.peerCypher) {
        return fail(501, Codes.methodNotAllowed, `the ${engine.descriptor.kind} engine cannot run Cypher`);
      }
      try {
        await engine.peerCypher(alias, url, token);
      } catch (error) {
        return fail(502, Codes.notFound, String((error as Error)?.message ?? error));
      }
      return json({ id: this.#name, alias, url, kind: "cypher" });
    }
    return fail(400, Codes.invalidRequest, "url must be a quack: URL or a graph URL");
  }

  /** Drop a peer. Nothing is written back — the peer already has the writes. */
  async #peerDetach(alias: string, principal: Principal): Promise<Response> {
    if (principal.kind !== "owner") return fail(403, Codes.forbidden, "owner credential required");
    const engine = await this.#openEngine();
    if (!engine.peerDetach) return fail(501, Codes.methodNotAllowed, "this engine has no peers");
    await engine.peerDetach(alias);
    return json({ id: this.#name, detached: alias });
  }

  async #attach(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as {
      peer?: unknown;
      token?: unknown;
      as?: unknown;
      writable?: unknown;
    } | null;
    const peer = typeof body?.peer === "string" ? body.peer : "";
    const token = typeof body?.token === "string" ? body.token : "";
    if (!isGraphId(peer)) return fail(400, Codes.invalidRequest, "peer must be a database id");
    if (token === "") return fail(400, Codes.invalidRequest, "token is required: a credential for the peer");
    if (peer === this.#name) {
      // Fetching the peer would queue behind this very request: one object, one
      // queue, no second caller. Refusing is the only answer that terminates.
      return fail(400, Codes.invalidRequest, "a database cannot mount itself");
    }

    // Checked before the peer is fetched, not after: an alias that is not a SQL
    // identifier is a caller error, and a round trip does not make it truer.
    const requested = typeof body?.as === "string" && body.as !== "" ? body.as : peer;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(requested)) {
      return fail(
        400,
        Codes.invalidRequest,
        "as must be a SQL identifier: a letter or underscore, then letters, digits or underscores",
      );
    }

    const engine = await this.#openEngine();
    if (!engine.descriptor.attach || !engine.attach) {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot mount another database: it has one store and no ATTACH`,
      );
    }
    const namespace = this.env.GRAPH;
    if (!namespace) {
      return fail(
        501,
        Codes.txUnsupported,
        "this object was given no namespace binding, so it cannot reach a peer database",
      );
    }

    const response = await namespace.get(namespace.idFromName(peer)).fetch("https://graph.internal/export", {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      return fail(
        response.status,
        Codes.invalidRequest,
        `the peer refused its snapshot: ${(await response.text()).slice(0, 256)}`,
      );
    }
    const format = response.headers.get("x-durelate-format");
    if (format !== engine.descriptor.snapshotFormat) {
      return fail(
        400,
        Codes.invalidRequest,
        `the peer's snapshot is ${format ?? "unlabelled"}, and this engine mounts ${engine.descriptor.snapshotFormat}`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());

    // Writing into another database is an owner-level act on *both* sides: the
    // peer's `/import` requires its owner token, and this flag decides whether
    // the engine opens the attachment read-only. A read credential can mount;
    // it cannot write back.
    const writable = body?.writable === true;
    const alias = requested;

    try {
      const attached = await engine.attach(alias, bytes, { readOnly: !writable });
      this.#mounts.set(attached.name, {
        peer,
        base: await sha256Bytes(bytes),
        writable,
      });
      return json({
        id: this.#name,
        peer,
        attached: attached.name,
        tables: attached.tables,
        bytes: bytes.length,
        writable,
      });
    } catch (error) {
      return fail(400, Codes.invalidRequest, String((error as Error)?.message ?? error));
    }
  }

  /**
   * Write an attachment's bytes back to the graph that owns them.
   *
   * This is the second half of "two databases talking": the mount gave this
   * object a copy, the writes went into that copy, and now the copy goes home.
   * The peer decides whether to accept it — it compares the hash it is given
   * against its own bytes, so a mount that has gone stale cannot overwrite
   * work done in the meantime.
   */
  async #flush(alias: string, request: Request, principal: Principal): Promise<Response> {
    if (principal.kind === "data" && principal.mode !== "read_write") {
      return fail(403, Codes.forbidden, "a read-only credential cannot write back to a peer");
    }
    const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === "string" ? body.token : "";
    if (token === "") return fail(400, Codes.invalidRequest, "token is required: the peer's owner credential");

    const engine = await this.#openEngine();
    if (!engine.flush) {
      return fail(501, Codes.txUnsupported, `the ${engine.descriptor.kind} engine cannot write an attachment back`);
    }
    const mount = this.#mounts.get(alias);
    if (!mount) return fail(404, Codes.notFound, `no attached database named ${alias}`);
    if (!mount.writable) {
      return fail(400, Codes.invalidRequest, `${alias} was mounted read-only; mount it writable to write back`);
    }
    const namespace = this.env.GRAPH;
    if (!namespace) {
      return fail(501, Codes.txUnsupported, "this object was given no namespace binding, so it cannot reach a peer");
    }

    let bytes: Uint8Array;
    try {
      bytes = await engine.flush(alias);
    } catch (error) {
      return fail(400, Codes.invalidRequest, String((error as Error)?.message ?? error));
    }

    const response = await namespace.get(namespace.idFromName(mount.peer)).fetch("https://graph.internal/import", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-durelate-if-unchanged": mount.base,
      },
      body: bytes as unknown as BodyInit,
    });
    if (response.status === 409) {
      return fail(
        409,
        Codes.conflict,
        `the peer changed since ${alias} was mounted; detach, re-attach and replay the writes`,
      );
    }
    if (!response.ok) {
      return fail(
        response.status,
        Codes.invalidRequest,
        `the peer refused the write-back: ${(await response.text()).slice(0, 256)}`,
      );
    }

    mount.base = await sha256Bytes(bytes);
    return json({ id: this.#name, peer: mount.peer, flushed: alias, bytes: bytes.length });
  }

  async #detach(alias: string): Promise<Response> {
    const engine = await this.#openEngine();
    if (!engine.detach) {
      return fail(501, Codes.txUnsupported, `the ${engine.descriptor.kind} engine cannot mount another database`);
    }
    try {
      const name = decodeURIComponent(alias);
      await engine.detach(name);
      this.#mounts.delete(name);
      return json({ id: this.#name, detached: name });
    } catch (error) {
      return fail(404, Codes.notFound, String((error as Error)?.message ?? error));
    }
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
      statement?: unknown;
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
      accessMode?: unknown;
    } | null;
    const statement = typeof body?.statement === "string" ? body.statement : body?.cypher;

    await this.#sweepTransactions();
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

    const engine = await this.#openEngine();
    if (!engine.descriptor.transactions) {
      return fail(
        501,
        Codes.txUnsupported,
        `the ${engine.descriptor.kind} engine cannot hold a transaction open across requests; ` +
          `send one statement per request, or use a script`,
      );
    }
    let engineTx: string;
    try {
      engineTx = await engine.txBegin(mode === "read", budget.maxExecutionMs);
    } catch (error) {
      return fail(500, Codes.internal, String((error as Error)?.message ?? error));
    }

    this.#txSeq += 1;
    const entry: TxEntry = {
      id: txId(this.#txSeq),
      engineTx,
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
    if (typeof statement === "string" && statement.trim() !== "") {
      const result = await this.#txExecute(entry, statement, body?.params);
      if (result.error) {
        await engine.txRollback(engineTx);
        this.#txs.delete(entry.id);
        await this.#audit(principal, mode, statement, body?.params, 0, 0, result.error.code);
        // The transaction is gone: a failing begin statement rolls the fresh
        // transaction back rather than leaking its pin, so the error carries no
        // transaction block a client could try to use.
        return json(this.#errorEnvelope(result), 400);
      }
      await this.#audit(principal, mode, statement, body?.params, result.rows.length, result.elapsed_ms ?? 0, null);
      return json({ data: this.#v2Data(result), transaction: this.#txBlock(entry) }, 201);
    }

    return json({ transaction: this.#txBlock(entry) }, 201);
  }

  async #txRun(id: string, request: Request, principal: Principal): Promise<Response> {
    await this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);

    const body = (await request.json().catch(() => null)) as {
      statement?: unknown;
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
    } | null;
    const statement = typeof body?.statement === "string" ? body.statement : body?.cypher;

    if (entry.failed) {
      return fail(400, Codes.txFailed, `transaction ${id} has failed; roll it back`);
    }

    // An empty body is the keep-alive probe: it touches the lease and runs
    // nothing, exactly as the native surface's tx routes do.
    if (!body || typeof statement !== "string" || statement.trim() === "") {
      entry.last_used = Date.now();
      return json({ transaction: this.#txBlock(entry) });
    }

    const budget = effectiveCaps(
      this.#caps,
      principal.kind === "data" ? principal.token : undefined,
      typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
    );
    entry.max_execution_ms = budget.maxExecutionMs;

    const result = await this.#txExecute(entry, statement, body.params);
    await this.#audit(principal, entry.mode, statement, body.params, result.rows.length, result.elapsed_ms ?? 0, result.error?.code ?? null);

    if (result.error) {
      // The engine refuses every later statement on a failed transaction until
      // it is rolled back; record that so commit answers honestly.
      entry.failed = true;
      return json({ ...this.#errorEnvelope(result), transaction: this.#txBlock(entry) }, 400);
    }
    return json({ data: this.#v2Data(result), transaction: this.#txBlock(entry) });
  }

  async #txCommit(id: string, request: Request, principal: Principal): Promise<Response> {
    await this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);
    if (entry.failed) {
      await this.#closeTransaction(entry);
      return fail(400, Codes.txFailed, `transaction ${id} has failed; roll it back`);
    }

    const body = (await request.json().catch(() => null)) as {
      statement?: unknown;
      cypher?: unknown;
      params?: unknown;
      maxExecutionMs?: unknown;
    } | null;
    const statement = typeof body?.statement === "string" ? body.statement : body?.cypher;

    const engine = await this.#openEngine();
    if (body && typeof statement === "string" && statement.trim() !== "") {
      const budget = effectiveCaps(
        this.#caps,
        principal.kind === "data" ? principal.token : undefined,
        typeof body.maxExecutionMs === "number" ? body.maxExecutionMs : undefined,
      );
      entry.max_execution_ms = budget.maxExecutionMs;
      const result = await this.#txExecute(entry, statement, body.params);
      if (result.error) {
        await this.#closeTransaction(entry);
        await this.#audit(principal, entry.mode, statement, body.params, 0, result.elapsed_ms ?? 0, result.error.code);
        return json(this.#errorEnvelope(result), 400);
      }
      await this.#audit(principal, entry.mode, statement, body.params, result.rows.length, result.elapsed_ms ?? 0, null);
      const committed = await engine.txCommit(entry.engineTx);
      this.#txs.delete(id);
      if (committed.error) return json(this.#errorEnvelope(committed), 400);
      return json({ data: this.#v2Data(result), bookmark: committed.bookmark ?? null });
    }

    const committed = await engine.txCommit(entry.engineTx);
    this.#txs.delete(id);
    if (committed.error) return json(this.#errorEnvelope(committed), 400);
    return json({ bookmark: committed.bookmark ?? null });
  }

  async #txRollback(id: string): Promise<Response> {
    await this.#sweepTransactions();
    const entry = this.#txs.get(id);
    if (!entry) return fail(404, Codes.txNotFound, `no open transaction ${id}`);
    await this.#closeTransaction(entry);
    return json({ id, rolled_back: true }, 202);
  }

  async #txExecute(entry: TxEntry, statement: string, params: unknown): Promise<EngineResult> {
    const engine = this.#engine;
    if (!engine) throw new Error("durelate: transaction without an engine");
    const result = await engine.txQuery(
      entry.engineTx,
      statement,
      params && typeof params === "object" ? JSON.stringify(params) : null,
    );
    entry.last_used = Date.now();
    return result;
  }

  async #closeTransaction(entry: TxEntry): Promise<void> {
    this.#txs.delete(entry.id);
    await this.#engine?.txRollback(entry.engineTx);
  }

  async #sweepTransactions(): Promise<void> {
    const cutoff = Date.now() - this.#idleMs;
    for (const entry of [...this.#txs.values()]) {
      if (entry.last_used < cutoff) await this.#closeTransaction(entry);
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

  #v2Data(result: EngineResult): { fields: string[]; values: unknown[][] } {
    const fields = result.columns;
    return {
      fields,
      values: result.rows.map((row) => fields.map((column) => row[column] ?? null)),
    };
  }

  #errorEnvelope(result: EngineResult): { errors: Array<{ code: string; message: string }> } {
    return {
      errors: [
        {
          code: result.error?.code ?? Codes.internal,
          message: result.error?.message ?? "statement failed",
        },
      ],
    };
  }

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

  /**
   * Open the graph's engine, once.
   *
   * The kind is read from the object's own storage, not from D1: a graph must
   * still answer a statement when the registry is unreachable.
   */
  async #openEngine(): Promise<GraphEngine> {
    if (this.#engine) return this.#engine;
    const engine = await openEngine(await this.#kind(), this.ctx.storage as never, this.#name);
    this.#engine = engine;
    this.#foldedAt = await engine.storageBytes();
    return engine;
  }

  async #kind(): Promise<EngineKind> {
    if (this.#engineKind) return this.#engineKind;
    const recorded = await this.ctx.storage.get<EngineKind>(ENGINE_KEY);
    this.#engineKind = isEngineKind(recorded) ? recorded : DEFAULT_ENGINE;
    return this.#engineKind;
  }

  /**
   * Fold when the store has grown past the budget. Cheap and idempotent: an
   * engine that defers nothing (SQLite) answers immediately.
   */
  async #maybeFold(engine: GraphEngine): Promise<void> {
    const bytes = await engine.storageBytes();
    if (bytes - this.#foldedAt >= CHECKPOINT_GROWTH_BYTES) {
      await this.#fold(engine);
      return;
    }
    if (bytes > this.#foldedAt) await this.#armFold();
  }

  async #fold(engine: GraphEngine): Promise<void> {
    await engine.checkpoint();
    this.#foldedAt = await engine.storageBytes();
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
    // A restore is complete only once this object is gone: the next request
    // must build its engine from the restored bytes, and two PGlite instances
    // do not fit in one object's memory.
    await this.#serialize(async () => {
      await this.#sweepTransactions();
      const engine = this.#engine;
      if (!engine) return;
      if ((await engine.storageBytes()) > this.#foldedAt) {
        await this.#fold(engine);
      }
      if ((await engine.storageBytes()) > this.#foldedAt) await this.#armFold();
    });
  }

  get #caps() {
    return capsFromEnv(this.env);
  }
}
