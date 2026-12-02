/**
 * One Durable Object per graph.
 *
 * The object owns the engine, the token that claims it, and the only durable
 * copy of its data. Everything else in durelate is routing.
 *
 * Why a Durable Object and not a Worker: Relate is one graph per store, one
 * process, single-threaded, and its storage layer is a *synchronous* VFS.
 * A Durable Object is the only Cloudflare primitive that gives all three —
 * a single-threaded execution context, synchronous SQLite, and state that
 * outlives the isolate.
 */

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";
import { liveSlots, reclaim } from "./catalog.ts";
import { exportImage, importImage } from "./image.ts";
import { isValidGraphName, openGraph, parseEnvelope, type RelateDb } from "./relate.ts";
import { isWasmTrap } from "./relate-wasm/trap.js";

const TOKEN_KEY = "token_hash";

/**
 * Fold the WAL once the store has grown this much since the last fold.
 *
 * A byte budget rather than a commit count: one `UNWIND` can write a
 * thousand relationships, so statements say little about WAL growth. The
 * engine's own trigger is 64 MiB or 10 000 commits, and the wasm build has
 * no background checkpoint thread, so a host that writes a little would
 * otherwise never fold at all.
 */
const CHECKPOINT_GROWTH_BYTES = 256 * 1024;

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

/** Length-independent compare, so a wrong token leaks nothing by timing. */
const sameHash = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export class Graph extends DurableObject<Env> {
  #db?: RelateDb;
  #importing = false;
  /** Store size at the last successful fold. */
  #foldedAt = 0;

  get #name(): string {
    const name = this.ctx.id.name;
    if (!name) throw new Error("durelate: a graph object must be addressed by name");
    return name;
  }

  async #engine(): Promise<RelateDb> {
    if (this.#importing) throw new Error("durelate: the graph is being restored");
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
  #maybeFold(db: RelateDb): void {
    const bytes = this.#storeBytes();
    if (bytes - this.#foldedAt < CHECKPOINT_GROWTH_BYTES) return;
    this.#fold(db);
  }

  /** Fold the WAL, then reclaim the slots the fold freed. */
  #fold(db: RelateDb): void {
    db.checkpoint();
    reclaim(this.ctx.storage.sql, this.#name);
    this.#foldedAt = this.#storeBytes();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Claim: idempotent, and refuses to overwrite an existing claim.
    if (url.pathname === "/init" && request.method === "POST") {
      const { tokenHash } = (await request.json()) as { tokenHash: string };
      const existing = await this.ctx.storage.get<string>(TOKEN_KEY);
      if (existing && !sameHash(existing, tokenHash)) {
        return json({ error: "graph already claimed" }, 409);
      }
      if (!existing) await this.ctx.storage.put(TOKEN_KEY, tokenHash);
      return json({ name: this.#name, claimed: true });
    }

    if (!isValidGraphName(this.#name)) {
      return json({ error: "invalid graph name" }, 400);
    }

    const stored = await this.ctx.storage.get<string>(TOKEN_KEY);
    if (!stored) return json({ error: "graph is not claimed" }, 409);
    const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!presented || !sameHash(stored, await sha256Hex(presented))) {
      return json({ error: "unauthorized" }, 401);
    }

    try {
      switch (`${request.method} ${url.pathname}`) {
        case "GET /info": {
          const db = await this.#engine();
          return json({ name: this.#name, bytes: this.#storeBytes(), engine: "relate", ready: db !== undefined });
        }

        case "POST /query":
        case "POST /script": {
          const body = (await request.json()) as {
            cypher?: string;
            params?: Record<string, unknown>;
          };
          if (typeof body.cypher !== "string" || body.cypher.trim() === "") {
            return json({ error: "cypher is required" }, 400);
          }
          const db = await this.#engine();
          const params = body.params ? JSON.stringify(body.params) : null;
          if (url.pathname === "/query") {
            const envelope = db.execute(body.cypher, params);
            this.#maybeFold(db);
            return new Response(envelope, {
              headers: { "content-type": "application/json; charset=utf-8" },
            });
          }
          const envelopes = db.executeScript(body.cypher, params);
          this.#maybeFold(db);
          return new Response(JSON.stringify(envelopes), {
            headers: { "content-type": "application/json; charset=utf-8" },
          });
        }

        case "GET /export": {
          // Fold first: an unfolded WAL is replayed history, and copying it
          // into a snapshot makes every export larger than the graph.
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

        case "POST /checkpoint": {
          const db = await this.#engine();
          const before = this.#storeBytes();
          this.#fold(db);
          return json({
            name: this.#name,
            before,
            after: this.#foldedAt,
            folded: before - this.#foldedAt,
          });
        }

        case "POST /wipe": {
          this.#db = undefined;
          this.#importing = true;
          try {
            this.ctx.storage.transactionSync(() => {
              this.ctx.storage.sql.exec(`DELETE FROM relate_chunks`);
              this.ctx.storage.sql.exec(`DELETE FROM relate_files`);
            });
            await this.ctx.storage.deleteAll();
          } finally {
            this.#importing = false;
          }
          return json({ name: this.#name, wiped: true });
        }

        case "POST /import": {
          const bytes = new Uint8Array(await request.arrayBuffer());
          // Drop the engine before touching the tables it owns: a live
          // engine would write over the restored chunks.
          this.#db = undefined;
          this.#importing = true;
          try {
            importImage(this.ctx.storage.sql, bytes, (fn) =>
              this.ctx.storage.transactionSync(fn),
            );
          } finally {
            this.#importing = false;
          }
          return json({ name: this.#name, restored: bytes.length });
        }

        default:
          return json({ error: "not found" }, 404);
      }
    } catch (error) {
      // A Rust panic traps the wasm instance and poisons it for the life of
      // the isolate. Resetting the object is the documented recovery.
      if (isWasmTrap(error)) {
        this.#db = undefined;
        this.ctx.abort("relate engine trapped");
      }
      const envelope = (() => {
        try {
          return parseEnvelope(String((error as Error)?.message ?? error));
        } catch {
          return undefined;
        }
      })();
      return json({ error: envelope?.error ?? String((error as Error)?.message ?? error) }, 500);
    }
  }
}
