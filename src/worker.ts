/**
 * The control plane.
 *
 * Routing, tenant keys, the snapshot archive and the control-event log live
 * here; the graph data, the credentials that reach it, the transaction
 * registry and the audit ring live in the Durable Object. That split is
 * deliberate — the Worker can be replaced or redeployed without touching a
 * single graph, and a lost D1 database costs discovery and history, not
 * access.
 *
 * Two credentials, two planes:
 *
 *   tk_…   a tenant key: mint, list, prune. Never reaches a graph.
 *   ok_…   a graph's owner token: every control-plane verb *on that graph*.
 *   dk_…   a data token: statements only, with a mode and caps.
 *
 * The Worker verifies tenant keys (they are its own table) and forwards
 * everything else: the object is the only thing that knows a graph's tokens,
 * so authorization survives losing the registry entirely.
 */

import { capsFromEnv, bodyViolation, requestedExecutionMs } from "./caps.ts";
import { DEFAULT_ENGINE, isEngineKind } from "./engines/types.ts";
import type { Env } from "./env.ts";
import type { Graph } from "./graph-do.ts";
import {
  isGraphId,
  isGraphName,
  newGraphId,
  newOwnerToken,
  newTenantId,
  newTenantKey,
  sha256Hex,
  tenantKeySecret,
} from "./ids.ts";
import { openapi } from "./openapi.ts";
import {
  deleteGraph,
  deleteTenant,
  ensureSchema,
  findTenantByKeyHash,
  getGraph,
  insertGraphPending,
  insertTenant,
  listAllGraphs,
  listEvents,
  listGraphs,
  listTenants,
  markGraphReady,
  recordEvent,
  renameGraph,
  type GraphRow,
  type TenantRow,
} from "./registry.ts";
import {
  findSnapshot,
  listSnapshots,
  loadSnapshot,
  prunePreImages,
  purgeSnapshot,
  saveSnapshot,
} from "./snapshots.ts";
import {
  acceptsContentType,
  discovery,
  parseStatement,
  tokenFromAuthorization,
  v2Failure,
  v2Success,
} from "./v2.ts";
import { Codes, WIRE_VERSION, fail, json, parseEnvelope, type WireEnvelope } from "./wire.ts";

export { Graph } from "./graph-do.ts";

/** One schema check per isolate, not one per request. */
let schema: Promise<void> | undefined;

/**
 * Which namespace hosts a graph.
 *
 * Production runs one Worker per engine family and binds each one's `Graph`
 * class across scripts; development registers every engine in one script and
 * binds `GRAPH`. Falling back to `GRAPH` is what lets the same routing code run
 * in both shapes.
 */
const namespace = (env: Env, engine: string): DurableObjectNamespace<Graph> => {
  const bound =
    engine === "pglite"
      ? env.GRAPH_PGLITE
      : engine === "sqlite"
        ? env.GRAPH_SQLITE
        : engine === "duckdb"
          ? env.GRAPH_DUCKDB
          : env.GRAPH_RELATE;
  const chosen = bound ?? env.GRAPH;
  if (!chosen) throw new Error(`durelate: no Durable Object namespace for the '${engine}' engine`);
  return chosen;
};

/** A graph's engine, cached per isolate: it is fixed at creation. */
const engines = new Map<string, string>();
const ENGINE_CACHE_MS = 60_000;
const engineCache = new Map<string, { engine: string; at: number }>();

const engineOf = async (env: Env, id: string): Promise<string> => {
  const cached = engineCache.get(id);
  if (cached && Date.now() - cached.at < ENGINE_CACHE_MS) return cached.engine;
  const row = await env.DB.prepare(`SELECT engine FROM graphs WHERE id = ?`)
    .bind(id)
    .first<{ engine: string }>();
  const engine = row?.engine ?? "relate";
  engineCache.set(id, { engine, at: Date.now() });
  engines.set(id, engine);
  return engine;
};

/** Forward to the object, keeping the caller's credential so the object decides. */
const forward = async (env: Env, id: string, path: string, init?: RequestInit): Promise<Response> => {
  const ns = namespace(env, await engineOf(env, id));
  return await ns.get(ns.idFromName(id)).fetch(`https://graph.internal${path}`, init);
};

const authHeader = (request: Request): Record<string, string> => {
  const authorization = request.headers.get("authorization");
  return authorization ? { authorization } : {};
};

/** The credential as a token, whichever scheme carried it. */
const presentedToken = (request: Request): string | null =>
  tokenFromAuthorization(request.headers.get("authorization"));

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // Public and outside the registry gate: tooling probes discovery before it
    // has credentials, and it must answer even when D1 is unreachable.
    if (url.pathname === "/") return json(discovery(url.origin));
    if (url.pathname === "/openapi.json") return json(openapi(url.origin));
    if (url.pathname === "/service") return json(service(url.origin));

    try {
      schema ??= ensureSchema(env.DB);
      await schema;
    } catch (error) {
      schema = undefined;
      return fail(
        503,
        Codes.registryUnavailable,
        `registry unavailable: ${String((error as Error)?.message ?? error)}`,
      );
    }

    try {
      return await route(request, env, url, segments);
    } catch (error) {
      return fail(500, Codes.internal, String((error as Error)?.message ?? error));
    }
  },
} satisfies ExportedHandler<Env>;

async function route(
  request: Request,
  env: Env,
  url: URL,
  segments: string[],
): Promise<Response> {
  const method = request.method;

  // --- Quack -------------------------------------------------------------
  // Quack's client posts to `/quack` on the host it was given, and carries no
  // graph in the URL. The graph arrives in a header the client's secret adds
  // (EXTRA_HTTP_HEADERS), which is why no part of quack had to be changed to
  // address one object. The body is opaque: it goes to the object untouched.
  if (url.pathname === "/quack") {
    if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
    const id = request.headers.get("x-durelate-graph") ?? "";
    if (!id) return fail(400, Codes.invalidRequest, "x-durelate-graph is required");
    const body = await request.arrayBuffer();
    return await forward(env, id, "/quack", {
      method: "POST",
      headers: {
        "content-type": "application/vnd.duckdb",
        "cf-connecting-ip": request.headers.get("cf-connecting-ip") ?? "",
      },
      body,
    });
  }

  // --- Query API v2 ------------------------------------------------------
  if (segments[0] === "db" && segments[1] && segments[2] === "query" && segments[3] === "v2") {
    return handleV2(request, env, segments[1], segments.slice(4));
  }

  // --- tenants -----------------------------------------------------------
  if (segments[0] === "tenants") {
    const admin = await requireAdmin(env, request);
    if ("response" in admin) return admin.response;
    if (segments.length === 1 && method === "POST") return createTenant(request, env);
    if (segments.length === 1 && method === "GET") {
      const tenants = await listTenants(env.DB);
      return json({ tenants: tenants.map(publicTenant) });
    }
    if (segments.length === 2 && method === "DELETE") {
      return destroyTenant(env, segments[1]!, url);
    }
    return fail(405, Codes.methodNotAllowed, "method not allowed");
  }

  // --- collection --------------------------------------------------------
  if (segments[0] === "graphs" && segments.length === 1) {
    if (method === "POST") return createGraph(request, env);
    if (method === "GET") return list(request, env, url);
    return fail(405, Codes.methodNotAllowed, "method not allowed");
  }

  // --- adopt (operator) --------------------------------------------------
  if (segments[0] === "graphs" && segments[1] === "adopt" && method === "POST") {
    const admin = await requireAdmin(env, request);
    if ("response" in admin) return admin.response;
    return adoptGraph(request, env);
  }

  // --- one graph ---------------------------------------------------------
  if (segments[0] === "graphs" && segments.length >= 2) {
    const id = segments[1]!;
    if (!isGraphId(id)) return fail(400, Codes.invalidRequest, "invalid graph id");

    // Never touch the namespace for an id the registry does not know: `get()`
    // on a namespace creates the object (and its storage), so probing ids
    // would be a way to allocate storage without minting a graph.
    const row = await getGraph(env.DB, id);
    if (!row) return fail(404, Codes.graphNotFound, `graph not found: ${id}`);

    if (segments.length === 2) {
      if (method === "GET") {
        return forward(env, id, "/info", { headers: authHeader(request) });
      }
      if (method === "PATCH") return renameGraphRoute(request, env, row);
      if (method === "DELETE") return destroyGraph(request, env, row);
      return fail(405, Codes.methodNotAllowed, "method not allowed");
    }

    const action = segments[2]!;
    switch (action) {
      case "query":
      case "script":
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return forwardStatement(request, env, id, action);

      case "schema":
        if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return forward(env, id, `/schema${url.search}`, { headers: authHeader(request) });

      case "audit":
        if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return forward(env, id, `/audit${url.search}`, { headers: authHeader(request) });

      case "checkpoint":
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return forward(env, id, "/checkpoint", {
          method: "POST",
          headers: authHeader(request),
        });

      case "export":
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return exportGraph(request, env, row);

      case "import":
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return importGraph(request, env, row);

      case "wipe":
        // Empty the store, keep the identity: the id, the tokens and the
        // snapshot archive all survive, so a wipe is reversible from a
        // pre-delete image the same way a destroy is.
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        return wipeGraph(request, env, row);

      case "attach": {
        // Mount a peer database, by id. The object does the fetching — egress
        // is the host's — so the body carries the *peer's* credential, while
        // the caller's own credential authorizes the mount itself.
        if (segments.length === 3) {
          if (method === "POST" || method === "GET") {
            return forward(env, id, "/attach", {
              method,
              headers: { ...authHeader(request), "content-type": "application/json" },
              ...(method === "POST" ? { body: await request.text() } : {}),
            });
          }
          return fail(405, Codes.methodNotAllowed, "method not allowed");
        }
        if (segments.length === 4 && method === "DELETE") {
          return forward(env, id, `/attach/${encodeURIComponent(segments[3]!)}`, {
            method: "DELETE",
            headers: authHeader(request),
          });
        }
        if (segments.length === 5 && segments[4] === "flush" && method === "POST") {
          return forward(env, id, `/attach/${encodeURIComponent(segments[3]!)}/flush`, {
            method: "POST",
            headers: { ...authHeader(request), "content-type": "application/json" },
            body: await request.text(),
          });
        }
        return fail(405, Codes.methodNotAllowed, "method not allowed");
      }

      case "peer": {
        // A quack peer: the other object's own catalog, attached as a live link.
        // Unlike a mount nothing is copied, and unlike a federated catalog the
        // statements run there, so a write happens during the statement.
        if (segments.length === 3) {
          if (method === "POST" || method === "GET") {
            return forward(env, id, "/peer", {
              method,
              headers: { ...authHeader(request), "content-type": "application/json" },
              ...(method === "POST" ? { body: await request.text() } : {}),
            });
          }
          return fail(405, Codes.methodNotAllowed, "method not allowed");
        }
        if (segments.length === 4 && method === "DELETE") {
          return forward(env, id, `/peer/${encodeURIComponent(segments[3]!)}`, {
            method: "DELETE",
            headers: authHeader(request),
          });
        }
        return fail(405, Codes.methodNotAllowed, "method not allowed");
      }

      case "quack": {
        // The token a peer must present, for this object to serve. Never the
        // protocol itself: that arrives at the root as `POST /quack`, because
        // quack's client posts to a fixed path on the host it was given.
        if (segments.length === 4 && segments[3] === "token" && method === "GET") {
          return forward(env, id, "/quack/token", { headers: authHeader(request) });
        }
        return fail(404, Codes.notFound, "not found");
      }

      case "federate": {
        // A live link, not a mount: nothing is copied, so there is no snapshot
        // and no write-back. The body carries the *peer's* credential, which the
        // object holds in memory for as long as the link lasts.
        if (segments.length === 3) {
          if (method === "POST" || method === "GET") {
            return forward(env, id, "/federate", {
              method,
              headers: { ...authHeader(request), "content-type": "application/json" },
              ...(method === "POST" ? { body: await request.text() } : {}),
            });
          }
          return fail(405, Codes.methodNotAllowed, "method not allowed");
        }
        if (segments.length === 4 && method === "DELETE") {
          return forward(env, id, `/federate/${encodeURIComponent(segments[3]!)}`, {
            method: "DELETE",
            headers: authHeader(request),
          });
        }
        if (segments.length === 5 && segments[4] === "apply" && method === "POST") {
          return forward(env, id, `/federate/${encodeURIComponent(segments[3]!)}/apply`, {
            method: "POST",
            headers: { ...authHeader(request), "content-type": "application/json" },
            body: await request.text(),
          });
        }
        return fail(405, Codes.methodNotAllowed, "method not allowed");
      }

      case "tokens": {
        if (segments.length === 3) {
          if (method === "POST" || method === "GET") {
            return forward(env, id, "/tokens", {
              method,
              headers: { ...authHeader(request), "content-type": "application/json" },
              ...(method === "POST" ? { body: await request.text() } : {}),
            });
          }
          return fail(405, Codes.methodNotAllowed, "method not allowed");
        }
        if (segments.length === 4 && method === "DELETE") {
          return forward(env, id, `/tokens/${segments[3]}`, {
            method: "DELETE",
            headers: authHeader(request),
          });
        }
        return fail(405, Codes.methodNotAllowed, "method not allowed");
      }

      case "snapshots": {
        if (segments.length === 3 && method === "GET") {
          const verified = await verifyOwner(env, id, request);
          if (verified) return verified;
          return json({ snapshots: await listSnapshots(env, id) });
        }
        if (segments.length === 4) {
          const verified = await verifyOwner(env, id, request);
          if (verified) return verified;
          const snapshotId = segments[3]!;
          if (method === "DELETE") {
            const record = await findSnapshot(env, snapshotId);
            if (!record || record.graph !== id) {
              return fail(404, Codes.notFound, `no such snapshot: ${snapshotId}`);
            }
            await purgeSnapshot(env, snapshotId);
            await recordEvent(env.DB, {
              tenantId: row.tenant_id,
              graph: id,
              kind: "snapshot.purged",
              detail: { snapshot: snapshotId },
            });
            return json({ id: snapshotId, purged: true });
          }
          if (method === "GET") {
            const loaded = await loadSnapshot(env, snapshotId);
            if (!loaded || loaded.record.graph !== id) {
              return fail(404, Codes.notFound, `no such snapshot: ${snapshotId}`);
            }
            return new Response(loaded.bytes as unknown as BodyInit, {
              headers: {
                "content-type": "application/octet-stream",
                "content-disposition": `attachment; filename="${id}-${loaded.record.id}.drel"`,
                "x-durelate-sha256": loaded.record.sha256,
                "x-durelate-snapshot-kind": loaded.record.kind,
                "x-durelate-version": WIRE_VERSION,
              },
            });
          }
          return fail(405, Codes.methodNotAllowed, "method not allowed");
        }
        return fail(404, Codes.notFound, "not found");
      }

      case "events": {
        if (method !== "GET") return fail(405, Codes.methodNotAllowed, "method not allowed");
        const verified = await verifyOwner(env, id, request);
        if (verified) return verified;
        return json({
          events: await listEvents(env.DB, row.tenant_id, {
            graph: id,
            limit: Number(url.searchParams.get("limit") ?? 100),
          }),
        });
      }

      case "prune": {
        // Operator-only: drop a registry row whose object is gone or inert.
        if (method !== "POST") return fail(405, Codes.methodNotAllowed, "method not allowed");
        const admin = await requireAdmin(env, request);
        if ("response" in admin) return admin.response;
        await deleteGraph(env.DB, id);
        await recordEvent(env.DB, {
          tenantId: row.tenant_id,
          graph: id,
          kind: "graph.pruned",
          detail: { status: row.status },
        });
        return json({ id, pruned: true });
      }

      default:
        return fail(404, Codes.notFound, "not found");
    }
  }

  return fail(404, Codes.notFound, "not found");
}

// --- credentials -----------------------------------------------------------

const bearer = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

async function requireAdmin(
  env: Env,
  request: Request,
): Promise<{ ok: true } | { response: Response }> {
  const admin = env.ADMIN_TOKEN;
  if (!admin) {
    return {
      response: fail(404, Codes.notFound, "the operator surface is disabled (no ADMIN_TOKEN)"),
    };
  }
  const presented = presentedToken(request);
  if (!presented || presented !== admin) {
    return { response: fail(401, Codes.unauthorized, "operator token required") };
  }
  return { ok: true };
}

/** A tenant key, or the operator token (which sees every tenant). */
async function requireTenant(
  env: Env,
  request: Request,
): Promise<{ tenant: TenantRow; operator: boolean } | { response: Response }> {
  const presented = presentedToken(request);
  if (!presented) {
    return {
      response: fail(401, Codes.unauthorized, "authorization is required", {
        "www-authenticate": 'Basic realm="durelate"',
      }),
    };
  }
  if (env.ADMIN_TOKEN && presented === env.ADMIN_TOKEN) {
    return { tenant: { id: "operator", name: "operator", key_hash: "", created_at: 0 }, operator: true };
  }
  const secret = tenantKeySecret(presented);
  if (!secret) {
    return { response: fail(401, Codes.unauthorized, "a tenant key is required") };
  }
  const tenant = await findTenantByKeyHash(env.DB, await sha256Hex(secret));
  if (!tenant) return { response: fail(401, Codes.unauthorized, "invalid tenant key") };
  return { tenant, operator: false };
}

/** Confirm the caller holds the graph's owner token, via the object itself. */
async function verifyOwner(env: Env, id: string, request: Request): Promise<Response | null> {
  const verified = await forward(env, id, "/verify", { headers: authHeader(request) });
  if (verified.ok) return null;
  const body = await verified.text();
  return new Response(body, {
    status: verified.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// --- tenants ---------------------------------------------------------------

const publicTenant = (tenant: TenantRow) => ({
  id: tenant.id,
  name: tenant.name,
  created_at: tenant.created_at,
});

async function createTenant(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { name?: unknown };
  const name = typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : null;
  if (!name || name.length > 128) {
    return fail(400, Codes.invalidRequest, "name is required (1–128 characters)");
  }
  const key = newTenantKey();
  const tenant = await insertTenant(env.DB, {
    id: newTenantId(),
    name,
    keyHash: await sha256Hex(tenantKeySecret(key)!),
  });
  await recordEvent(env.DB, {
    tenantId: tenant.id,
    kind: "tenant.created",
    detail: { name: tenant.name },
  });
  return json({ ...publicTenant(tenant), key, note: "the key is shown once; store it now" }, 201);
}

async function destroyTenant(env: Env, id: string, url: URL): Promise<Response> {
  const graphs = await listGraphs(env.DB, id, 1000);
  if (graphs.length > 0 && !url.searchParams.has("force")) {
    return fail(
      409,
      Codes.conflict,
      `tenant ${id} still has ${graphs.length} graph(s); delete them first, or pass ?force=true`,
    );
  }
  for (const graph of graphs) {
    await forward(env, graph.id, "/wipe", { method: "POST" }).catch(() => undefined);
    await deleteGraph(env.DB, graph.id);
  }
  const deleted = await deleteTenant(env.DB, id);
  return json({ id, deleted, graphs: graphs.length });
}

// --- graphs ----------------------------------------------------------------

async function createGraph(request: Request, env: Env): Promise<Response> {
  const auth = await requireTenant(env, request);
  if ("response" in auth) return auth.response;
  // A graph belongs to a tenant, and the operator token is not one: it manages
  // tenants, not graphs. Refusing here keeps every graph row pointing at a real
  // tenant instead of inventing one called "operator".
  if (auth.operator) {
    return fail(
      403,
      Codes.forbidden,
      "mint with a tenant key; the operator token manages tenants, not graphs",
    );
  }

  const body = (await request.json().catch(() => ({}))) as { name?: unknown; engine?: unknown };
  const name = body.name === undefined || body.name === null ? null : String(body.name);
  if (name !== null && !isGraphName(name)) {
    return fail(400, Codes.invalidRequest, "name must match [a-z0-9][a-z0-9_-]{1,62}");
  }
  // The engine decides the store's format and the dialect the graph speaks, so
  // it is fixed at creation. `relate` is the default: it is what every graph
  // created before the host had a second engine already is.
  if (body.engine !== undefined && !isEngineKind(body.engine)) {
    return fail(400, Codes.invalidRequest, "engine must be one of relate, pglite, sqlite");
  }
  const engine = (body.engine as string | undefined) ?? DEFAULT_ENGINE;

  const id = newGraphId();
  const token = newOwnerToken();
  const tokenHash = await sha256Hex(token.slice(3));

  // Claim the object first, but only after a `pending` row exists: a registry
  // row must never point at an unclaimed graph, and a claim that then failed
  // to register must be visible (and prunable) rather than invisible.
  try {
    await insertGraphPending(env.DB, {
      id,
      tenantId: auth.tenant.id,
      ...(name !== null ? { name } : {}),
      tokenHash,
      engine,
    });
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/UNIQUE/i.test(message)) {
      return fail(
        409,
        Codes.conflict,
        `graph name ${JSON.stringify(name)} is already used by this tenant`,
      );
    }
    return fail(500, Codes.internal, `could not register the graph: ${message}`);
  }

  const claimed = await forward(env, id, "/init", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tokenHash, engine }),
  });
  if (!claimed.ok) {
    await deleteGraph(env.DB, id);
    return fail(502, Codes.internal, "could not claim the graph", {
      "x-durelate-detail": (await claimed.text()).slice(0, 500),
    });
  }

  await markGraphReady(env.DB, id);
  await recordEvent(env.DB, {
    tenantId: auth.tenant.id,
    graph: id,
    kind: "graph.created",
    detail: { name },
  });

  return json(
    {
      id,
      name,
      engine,
      token,
      url: new URL(`/graphs/${id}`, request.url).toString(),
      note: "the token is shown once; store it now",
    },
    201,
  );
}

async function list(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await requireTenant(env, request);
  if ("response" in auth) return auth.response;
  if (auth.operator) {
    const graphs = await listAllGraphs(env.DB);
    return json({
      graphs: graphs.map((graph) => ({
        id: graph.id,
        tenant_id: graph.tenant_id,
        name: graph.name,
        status: graph.status,
        engine: graph.engine,
        created_at: graph.created_at,
      })),
    });
  }
  const limit = Number(url.searchParams.get("limit") ?? 100);
  return json({ graphs: await listGraphs(env.DB, auth.tenant.id, Number.isFinite(limit) ? limit : 100) });
}

async function renameGraphRoute(request: Request, env: Env, row: GraphRow): Promise<Response> {
  const verified = await verifyOwner(env, row.id, request);
  if (verified) return verified;

  const body = (await request.json().catch(() => ({}))) as { name?: unknown };
  const name = body.name === null || body.name === undefined ? null : String(body.name);
  if (name !== null && !isGraphName(name)) {
    return fail(400, Codes.invalidRequest, "name must match [a-z0-9][a-z0-9_-]{1,62}");
  }
  try {
    await renameGraph(env.DB, row.id, name);
  } catch (error) {
    const message = String((error as Error)?.message ?? error);
    if (/UNIQUE/i.test(message)) {
      return fail(
        409,
        Codes.conflict,
        `graph name ${JSON.stringify(name)} is already used by this tenant`,
      );
    }
    return fail(500, Codes.internal, `could not register the graph: ${message}`);
  }
  await recordEvent(env.DB, {
    tenantId: row.tenant_id,
    graph: row.id,
    kind: "graph.renamed",
    detail: { from: row.name, to: name },
  });
  return json({ id: row.id, name });
}

async function adoptGraph(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as {
    id?: unknown;
    tenantId?: unknown;
    token?: unknown;
  };
  const id = typeof body.id === "string" ? body.id : "";
  const tenantId = typeof body.tenantId === "string" ? body.tenantId : "";
  const token = typeof body.token === "string" ? body.token : "";
  if (!isGraphId(id) || !tenantId || !token.startsWith("ok_")) {
    return fail(400, Codes.invalidRequest, "id, tenantId and an owner token are required");
  }
  const tokenHash = await sha256Hex(token.slice(3));
  const claimed = await forward(env, id, "/init", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tokenHash }),
  });
  if (!claimed.ok) {
    return fail(409, Codes.conflict, "the object is claimed by a different token");
  }
  const claim = (await claimed.json().catch(() => ({}))) as { engine?: unknown };
  if (!(await getGraph(env.DB, id))) {
    await insertGraphPending(env.DB, {
      id,
      tenantId,
      tokenHash,
      ...(typeof claim.engine === "string" ? { engine: claim.engine } : {}),
    });
    await markGraphReady(env.DB, id);
  }
  await recordEvent(env.DB, { tenantId, graph: id, kind: "graph.adopted" });
  return json({ id, adopted: true });
}

async function destroyGraph(request: Request, env: Env, row: GraphRow): Promise<Response> {
  const verified = await verifyOwner(env, row.id, request);
  if (verified) return verified;

  // A destroy is one mistaken curl from data loss, so it archives first. The
  // pre-image outlives the row: it is addressable by id, and purgeable.
  const exported = await forward(env, row.id, "/export", { headers: authHeader(request) });
  let preImage: string | null = null;
  if (exported.ok) {
    const bytes = new Uint8Array(await exported.arrayBuffer());
    const record = await saveSnapshot(
      env,
      {
        graph: row.id,
        tenantId: row.tenant_id,
        kind: "pre-delete",
        ...(exported.headers.get("x-durelate-format")
          ? { format: exported.headers.get("x-durelate-format") as string }
          : {}),
      },
      bytes,
    );
    preImage = record.id;
    await prunePreImages(env, row.id);
    await recordEvent(env.DB, {
      tenantId: row.tenant_id,
      graph: row.id,
      kind: "snapshot.created",
      detail: { snapshot: record.id, kind: "pre-delete" },
    });
  }

  const wiped = await forward(env, row.id, "/wipe", {
    method: "POST",
    headers: authHeader(request),
  });
  if (!wiped.ok) return wiped;
  await deleteGraph(env.DB, row.id);
  await recordEvent(env.DB, {
    tenantId: row.tenant_id,
    graph: row.id,
    kind: "graph.deleted",
    detail: { preImage },
  });
  return json({ id: row.id, destroyed: true, preImage });
}

// --- statements ------------------------------------------------------------

async function forwardStatement(
  request: Request,
  env: Env,
  id: string,
  action: "query" | "script",
): Promise<Response> {
  const text = await request.text();
  const violation = bodyViolation(new TextEncoder().encode(text).length, capsFromEnv(env));
  if (violation) return fail(413, violation.code, violation.message);

  return forward(env, id, `/${action}`, {
    method: "POST",
    headers: { ...authHeader(request), "content-type": "application/json" },
    body: text,
  });
}

async function wipeGraph(request: Request, env: Env, row: GraphRow): Promise<Response> {
  const verified = await verifyOwner(env, row.id, request);
  if (verified) return verified;

  const exported = await forward(env, row.id, "/export", { headers: authHeader(request) });
  let preImage: string | null = null;
  if (exported.ok) {
    const bytes = new Uint8Array(await exported.arrayBuffer());
    const record = await saveSnapshot(
      env,
      {
        graph: row.id,
        tenantId: row.tenant_id,
        kind: "pre-delete",
        ...(exported.headers.get("x-durelate-format")
          ? { format: exported.headers.get("x-durelate-format") as string }
          : {}),
      },
      bytes,
    );
    preImage = record.id;
    await prunePreImages(env, row.id);
  }

  const wiped = await forward(env, row.id, "/wipe", {
    method: "POST",
    headers: authHeader(request),
  });
  if (!wiped.ok) return wiped;
  await recordEvent(env.DB, {
    tenantId: row.tenant_id,
    graph: row.id,
    kind: "graph.wiped",
    detail: { preImage },
  });
  return json({ id: row.id, wiped: true, preImage });
}

async function exportGraph(request: Request, env: Env, row: GraphRow): Promise<Response> {
  const exported = await forward(env, row.id, "/export", { headers: authHeader(request) });
  if (!exported.ok) return exported;

  const bytes = new Uint8Array(await exported.arrayBuffer());
  const record = await saveSnapshot(
    env,
    {
      graph: row.id,
      tenantId: row.tenant_id,
      kind: "manual",
      ...(exported.headers.get("x-durelate-format")
        ? { format: exported.headers.get("x-durelate-format") as string }
        : {}),
    },
    bytes,
  );
  await recordEvent(env.DB, {
    tenantId: row.tenant_id,
    graph: row.id,
    kind: "graph.exported",
    detail: { snapshot: record.id, bytes: record.bytes },
  });
  return json({ snapshot: record }, 201);
}

async function importGraph(request: Request, env: Env, row: GraphRow): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { snapshotId?: unknown } | null;
  const snapshotId = typeof body?.snapshotId === "string" ? body.snapshotId : "";
  if (!snapshotId) return fail(400, Codes.invalidRequest, "snapshotId is required");

  const loaded = await loadSnapshot(env, snapshotId);
  if (!loaded) return fail(404, Codes.notFound, `no such snapshot: ${snapshotId}`);
  if (loaded.record.graph !== row.id) {
    return fail(
      409,
      Codes.conflict,
      `snapshot belongs to graph '${loaded.record.graph}', not '${row.id}'`,
    );
  }

  // Import replaces the whole store, so it archives what it replaces: the
  // operation is reversible until the pre-image is purged.
  const current = await forward(env, row.id, "/export", { headers: authHeader(request) });
  let preImage: string | null = null;
  if (current.ok) {
    const bytes = new Uint8Array(await current.arrayBuffer());
    const record = await saveSnapshot(
      env,
      {
        graph: row.id,
        tenantId: row.tenant_id,
        kind: "pre-import",
        ...(current.headers.get("x-durelate-format")
          ? { format: current.headers.get("x-durelate-format") as string }
          : {}),
      },
      bytes,
    );
    preImage = record.id;
    await prunePreImages(env, row.id);
  }

  const restored = await forward(env, row.id, "/import", {
    method: "POST",
    headers: authHeader(request),
    body: loaded.bytes as unknown as BodyInit,
  });
  if (!restored.ok) return restored;

  await recordEvent(env.DB, {
    tenantId: row.tenant_id,
    graph: row.id,
    kind: "graph.imported",
    detail: { snapshot: snapshotId, preImage, bytes: loaded.bytes.length },
  });
  return json({
    id: row.id,
    snapshotId,
    bytes: loaded.bytes.length,
    restored: true,
    preImage,
  });
}

// --- Query API v2 ----------------------------------------------------------

/**
 * `/db/{id}/query/v2` — the statement shape, and its managed transactions.
 *
 * The database name *is* the graph id: names are mutable labels that live in
 * D1, and a URL that changes under a client is worse than an opaque one.
 */
async function handleV2(
  request: Request,
  env: Env,
  id: string,
  rest: string[],
): Promise<Response> {
  const token = tokenFromAuthorization(request.headers.get("authorization"));
  if (!token) {
    return fail(401, Codes.unauthorized, "authorization is required", {
      "www-authenticate": 'Basic realm="durelate"',
    });
  }

  if (!isGraphId(id) || !(await getGraph(env.DB, id))) {
    return fail(
      404,
      Codes.graphNotFound,
      `semantic error: DatabaseNotFound: Graph not found: ${id}`,
    );
  }

  const txRoute = rest[0] === "tx";
  if (!txRoute && rest.length > 0) {
    return fail(400, Codes.invalidRequest, "not found");
  }

  if (!txRoute && request.method !== "POST") {
    return fail(405, Codes.methodNotAllowed, "method not allowed", { allow: "POST" });
  }

  // Only a request with a body has a media type to negotiate; the rollback
  // route is a body-less DELETE.
  if (request.method === "POST" && !acceptsContentType(request.headers.get("content-type"))) {
    return fail(
      415,
      Codes.unsupportedMediaType,
      `unsupported content type; send one of application/json, application/vnd.neo4j.query`,
    );
  }

  const text = await request.text();
  const violation = bodyViolation(new TextEncoder().encode(text).length, capsFromEnv(env));
  if (violation) return fail(413, violation.code, violation.message);

  let body: unknown = null;
  if (text.trim() !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      return fail(400, Codes.invalidRequest, "body must be valid JSON");
    }
  }
  const parsed = parseStatement(body, { requireStatement: !txRoute && request.method === "POST" });
  if ("error" in parsed) return json({ errors: [parsed.error] }, 400);

  const maxExecutionMs = requestedExecutionMs({
    maxExecutionTime: parsed.maxExecutionTime,
  });

  const forwardedBody = {
    ...(parsed.statement !== undefined ? { cypher: parsed.statement } : {}),
    ...(parsed.parameters !== undefined ? { params: parsed.parameters } : {}),
    ...(maxExecutionMs !== undefined ? { maxExecutionMs } : {}),
    ...(parsed.accessMode !== undefined ? { accessMode: parsed.accessMode } : {}),
    ...(parsed.dialect !== undefined ? { dialect: parsed.dialect } : {}),
  };

  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  // --- auto-commit ---
  if (!txRoute) {
    const forwarded = await forward(env, id, "/query", {
      method: "POST",
      headers,
      body: JSON.stringify(forwardedBody),
    });
    if (!forwarded.ok) return forwarded;
    const envelope = parseEnvelope(await forwarded.text());
    if (envelope.error) return json(v2Failure(envelope, Codes.internal), 400);
    return json(v2Success(envelope));
  }

  // --- managed transactions ---
  const txIdSegment = rest[1];
  const action = rest[2];

  if (txIdSegment === undefined) {
    if (request.method !== "POST") {
      return fail(405, Codes.methodNotAllowed, "method not allowed", { allow: "POST" });
    }
    const forwarded = await forward(env, id, "/tx", {
      method: "POST",
      headers,
      body: JSON.stringify(forwardedBody),
    });
    return translateTx(forwarded, 201);
  }

  if (action === undefined && request.method === "POST") {
    const forwarded = await forward(env, id, `/tx/${txIdSegment}`, {
      method: "POST",
      headers,
      body: JSON.stringify(forwardedBody),
    });
    return translateTx(forwarded, 200);
  }

  if (action === undefined && request.method === "DELETE") {
    const forwarded = await forward(env, id, `/tx/${txIdSegment}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    return translateTx(forwarded, 202);
  }

  if (action === "commit" && request.method === "POST") {
    const forwarded = await forward(env, id, `/tx/${txIdSegment}/commit`, {
      method: "POST",
      headers,
      body: JSON.stringify(forwardedBody),
    });
    return translateTx(forwarded, 200);
  }

  return fail(405, Codes.methodNotAllowed, "method not allowed");
}

/**
 * The object answers the tx routes in their final shape already (it owns the
 * registry), so this only fixes the status code for the route family and
 * stamps the wire version.
 */
async function translateTx(forwarded: Response, successStatus: number): Promise<Response> {
  const text = await forwarded.text();
  if (!forwarded.ok) {
    return new Response(text, {
      status: forwarded.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }
  return new Response(text, {
    status: successStatus,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// --- the route map ---------------------------------------------------------

const service = (origin: string) => ({
  service: "durelate",
  engine: "relate",
  wire_version: WIRE_VERSION,
  origin,
  routes: [
    "GET    /                            Query API v2 discovery",
    "GET    /openapi.json                the wire contract",
    "GET    /service                     this map",
    "POST   /tenants                     operator: create a tenant (ADMIN_TOKEN)",
    "GET    /tenants                     operator: list tenants (ADMIN_TOKEN)",
    "DELETE /tenants/:id                 operator: delete a tenant (ADMIN_TOKEN)",
    "POST   /graphs                      tenant: mint a graph",
    "GET    /graphs                      tenant: list graphs",
    "POST   /graphs/adopt                operator: re-register a live object",
    "GET    /graphs/:id                  owner: size and readiness",
    "PATCH  /graphs/:id                  owner: rename",
    "DELETE /graphs/:id                  owner: archive, then destroy",
    "POST   /graphs/:id/query            statement",
    "POST   /graphs/:id/script           statements",
    "GET    /graphs/:id/schema           the versioned schema document",
    "GET    /graphs/:id/audit            the query ring",
    "POST   /graphs/:id/attach           mount a peer database's snapshot",
    "GET    /graphs/:id/attach           the mounted peers",
    "DELETE /graphs/:id/attach/:name     unmount one",
    "POST   /graphs/:id/attach/:name/flush  write an attachment back to its owner",
    "POST   /graphs/:id/federate         link a live peer database (read its rows, write to it)",
    "GET    /graphs/:id/federate         the linked peers",
    "DELETE /graphs/:id/federate/:name   unlink one",
    "POST   /graphs/:id/federate/:name/apply  apply a statement once per row on the peer",
    "GET    /graphs/:id/events           control-plane events",
    "POST   /graphs/:id/checkpoint       fold the WAL",
    "POST   /graphs/:id/export           snapshot to D1 + R2",
    "POST   /graphs/:id/import           restore a snapshot",
    "GET    /graphs/:id/snapshots        snapshot history",
    "GET    /graphs/:id/snapshots/:sid   download an image",
    "DELETE /graphs/:id/snapshots/:sid   purge a snapshot",
    "POST   /graphs/:id/tokens           owner: mint a data token",
    "GET    /graphs/:id/tokens           owner: list data tokens",
    "DELETE /graphs/:id/tokens/:tid      owner: revoke a data token",
    "POST   /graphs/:id/prune            operator: drop an inert registry row",
    "POST   /db/:id/query/v2             Query API v2 statement",
    "POST   /db/:id/query/v2/tx          begin a transaction",
    "POST   /db/:id/query/v2/tx/:tx      run in a transaction",
    "POST   /db/:id/query/v2/tx/:tx/commit  commit",
    "DELETE /db/:id/query/v2/tx/:tx      roll back",
  ],
});

