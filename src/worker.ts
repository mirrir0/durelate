/**
 * The control plane.
 *
 * Routing, token minting and the snapshot archive live here; the graph data
 * and the authorization decision live in the Durable Object. That split is
 * deliberate — the Worker can be replaced or redeployed without touching a
 * single graph, and a lost D1 database costs discovery and history, not
 * access.
 */

import type { Env } from "./env.ts";
import { deleteGraph, ensureSchema, graphExists, insertGraph, listGraphs } from "./registry.ts";
import { isValidGraphName, type WireEnvelope } from "./relate.ts";
import { listSnapshots, loadSnapshot, saveSnapshot } from "./snapshots.ts";
import {
  ACCEPTED_CONTENT_TYPES,
  acceptsContentType,
  codeFor,
  discovery,
  parseStatement,
  tokenFromAuthorization,
  v2Error,
  v2Success,
} from "./v2.ts";

export { Graph } from "./graph-do.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

const newToken = (): string => {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
};

const newName = (): string => {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return `g-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
};

/** One schema check per isolate, not one per request. */
let schema: Promise<void> | undefined;

const stub = (env: Env, name: string) => env.GRAPH.get(env.GRAPH.idFromName(name));

/** Forward to the object, keeping the caller's token so the object decides. */
const forward = (env: Env, name: string, path: string, init?: RequestInit) =>
  stub(env, name).fetch(`https://graph.internal${path}`, init);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // Neo4j Query API v2 discovery. Public and outside the registry gate:
    // tooling probes it before it has credentials, and it must answer even
    // when D1 is unreachable.
    if (url.pathname === "/") return json(discovery());

    if (url.pathname === "/service") {
      return json({
        service: "durelate",
        engine: "relate",
        routes: [
          "GET    /                       Query API v2 discovery",
          "POST   /db/:name/query/v2      Query API v2 statement",
          "POST   /graphs",
          "GET    /graphs",
          "GET    /graphs/:name",
          "DELETE /graphs/:name",
          "POST   /graphs/:name/query",
          "POST   /graphs/:name/script",
          "POST   /graphs/:name/checkpoint",
          "POST   /graphs/:name/export",
          "POST   /graphs/:name/import",
          "GET    /graphs/:name/snapshots",
          "GET    /snapshots/:id",
        ],
      });
    }

    try {
      schema ??= ensureSchema(env.DB);
      await schema;
    } catch (error) {
      schema = undefined;
      return json({ error: `registry unavailable: ${String((error as Error)?.message ?? error)}` }, 503);
    }

    // --- Neo4j Query API v2 ----------------------------------------------
    if (segments[0] === "db" && segments[1] && segments[2] === "query" && segments[3] === "v2") {
      return handleV2(request, env, segments[1], segments.slice(4));
    }

    // --- collection -------------------------------------------------------
    if (segments[0] === "graphs" && segments.length === 1) {
      if (request.method === "POST") return createGraph(request, env);
      if (request.method === "GET") return list(env, request);
      return json({ error: "method not allowed" }, 405);
    }

    // --- snapshot bodies --------------------------------------------------
    if (segments[0] === "snapshots" && segments.length === 2) {
      if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
      const loaded = await loadSnapshot(env, segments[1]!);
      if (!loaded) return json({ error: "snapshot not found" }, 404);
      return new Response(loaded.bytes as unknown as BodyInit, {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${loaded.record.graph}-${loaded.record.id}.drel"`,
          "x-durelate-sha256": loaded.record.sha256,
        },
      });
    }

    // --- one graph --------------------------------------------------------
    if (segments[0] === "graphs" && segments.length >= 2) {
      const name = segments[1]!;
      if (!isValidGraphName(name)) return json({ error: "invalid graph name" }, 400);
      // Same reason as the v2 route: never touch the namespace for a name the
      // registry does not know, or a probe would allocate an object.
      if (!(await graphExists(env.DB, name))) {
        return json({ error: `graph not found: ${name}` }, 404);
      }

      if (segments.length === 2) {
        if (request.method === "DELETE") return destroyGraph(env, name, request);
        if (request.method === "GET") return forward(env, name, "/info", { headers: request.headers });
        return json({ error: "method not allowed" }, 405);
      }

      switch (segments[2]) {
        case "query":
        case "script":
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          return forward(env, name, `/${segments[2]}`, {
            method: "POST",
            headers: request.headers,
            body: request.body,
          });

        case "export":
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          return exportGraph(env, name, request);

        case "import": {
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          const body = (await request.json()) as { snapshotId?: string };
          if (!body.snapshotId) return json({ error: "snapshotId is required" }, 400);
          return importGraph(env, name, request, body.snapshotId);
        }

        case "checkpoint":
          if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
          return forward(env, name, "/checkpoint", { method: "POST", headers: request.headers });

        case "snapshots":
          if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
          return json({ snapshots: await listSnapshots(env, name) });

        default:
          return json({ error: "not found" }, 404);
      }
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function createGraph(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { name?: string };
  const name = body.name ?? newName();
  if (!isValidGraphName(name)) {
    return json({ error: "name must match [a-z0-9][a-z0-9_-]{1,62}" }, 400);
  }
  if (await graphExists(env.DB, name)) {
    return json({ error: "graph already exists" }, 409);
  }

  const token = newToken();
  const tokenHash = await sha256Hex(token);

  // Claim the object first: a registry row must never point at an unclaimed
  // graph. An object claimed by a create that then failed to register is
  // inert — nothing lists it and only the returned token could reach it.
  const claimed = await forward(env, name, "/init", {
    method: "POST",
    body: JSON.stringify({ tokenHash }),
    headers: { "content-type": "application/json" },
  });
  if (!claimed.ok) {
    return json({ error: "could not claim graph", detail: await claimed.text() }, 502);
  }

  await insertGraph(env.DB, name, tokenHash);

  return json(
    {
      name,
      token,
      url: new URL(`/graphs/${name}`, request.url).toString(),
      note: "the token is shown once; store it now",
    },
    201,
  );
}

async function list(env: Env, request: Request): Promise<Response> {
  const admin = env.ADMIN_TOKEN;
  if (!admin) return json({ error: "listing is disabled (no ADMIN_TOKEN configured)" }, 404);
  const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (presented !== admin) return json({ error: "unauthorized" }, 401);
  return json({ graphs: await listGraphs(env.DB) });
}

async function destroyGraph(env: Env, name: string, request: Request): Promise<Response> {
  const wiped = await forward(env, name, "/wipe", {
    method: "POST",
    headers: request.headers,
  });
  if (!wiped.ok) return wiped;
  await deleteGraph(env.DB, name);
  return json({ name, destroyed: true });
}

async function exportGraph(env: Env, name: string, request: Request): Promise<Response> {
  const exported = await forward(env, name, "/export", { headers: request.headers });
  if (!exported.ok) return exported;

  const bytes = new Uint8Array(await exported.arrayBuffer());
  const record = await saveSnapshot(env, name, bytes);
  return json({ snapshot: record }, 201);
}

async function importGraph(
  env: Env,
  name: string,
  request: Request,
  snapshotId: string,
): Promise<Response> {
  const loaded = await loadSnapshot(env, snapshotId);
  if (!loaded) return json({ error: "snapshot not found" }, 404);
  if (loaded.record.graph !== name) {
    return json(
      { error: `snapshot belongs to graph '${loaded.record.graph}', not '${name}'` },
      409,
    );
  }

  const restored = await forward(env, name, "/import", {
    method: "POST",
    headers: request.headers,
    body: loaded.bytes as unknown as BodyInit,
  });
  if (!restored.ok) return restored;
  return json({ name, snapshotId, bytes: loaded.bytes.length, restored: true });
}

// --- Neo4j Query API v2 ---------------------------------------------------

/**
 * `POST /db/{databaseName}/query/v2` — one auto-commit statement.
 *
 * The database name *is* the graph name: `/db/g-da5f159fe2fc/query/v2` runs
 * Cypher against that graph. Everything else is envelope translation around
 * the object's own `/query`, which stays the single place that touches the
 * engine.
 */
async function handleV2(
  request: Request,
  env: Env,
  name: string,
  rest: string[],
): Promise<Response> {
  const unauthorized = (message: string) =>
    new Response(JSON.stringify(v2Error("Neo.ClientError.Security.Unauthorized", message)), {
      status: 401,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "www-authenticate": 'Basic realm="durelate"',
      },
    });

  const token = tokenFromAuthorization(request.headers.get("authorization"));
  if (!token) return unauthorized("authorization is required");

  // Address the object only after the registry says it exists: `get()` on a
  // namespace creates the object (and its storage), so probing names would
  // otherwise be a way to allocate storage without minting a graph.
  if (!isValidGraphName(name) || !(await graphExists(env.DB, name))) {
    return json(
      v2Error(
        "Neo.ClientError.Database.DatabaseNotFound",
        `semantic error: DatabaseNotFound: Graph not found: ${name}`,
      ),
      404,
    );
  }

  // Explicit transactions need a begin/commit the WASM bundle does not
  // expose. Refusing beats answering 200 to a client that then believes it
  // is inside a transaction.
  if (rest.length > 0) {
    return json(
      v2Error(
        "Neo.ClientError.Request.Invalid",
        "this endpoint serves auto-commit statements only; /tx routes are not implemented",
      ),
      400,
    );
  }

  if (request.method !== "POST") {
    return new Response(JSON.stringify(v2Error("Neo.ClientError.Request.Invalid", "method not allowed")), {
      status: 405,
      headers: { "content-type": "application/json; charset=utf-8", allow: "POST" },
    });
  }

  if (!acceptsContentType(request.headers.get("content-type"))) {
    return json(
      v2Error(
        "Neo.ClientError.Request.Invalid",
        `unsupported content type; send one of ${ACCEPTED_CONTENT_TYPES.join(", ")}`,
      ),
      415,
    );
  }

  const parsed = parseStatement(await request.json().catch(() => null));
  if ("error" in parsed) return json({ errors: [parsed.error] }, 400);

  const forwarded = await forward(env, name, "/query", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ cypher: parsed.statement, params: parsed.parameters }),
  });

  if (!forwarded.ok) {
    const text = await forwarded.text();
    let message = text;
    try {
      message = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      /* not our envelope; pass the text through */
    }
    const code = forwarded.status === 401 ? "Neo.ClientError.Security.Unauthorized" : codeFor(message);
    return json(v2Error(code, message), forwarded.status === 401 ? 401 : 400);
  }

  const envelope = (await forwarded.json()) as WireEnvelope;
  if (envelope.error) {
    return json(v2Error(codeFor(envelope.error), envelope.error), 400);
  }
  return json(v2Success(envelope));
}
