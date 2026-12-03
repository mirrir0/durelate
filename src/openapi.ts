/**
 * The wire contract, as an OpenAPI 3.1 document.
 *
 * One document describes everything a client can rely on: the v2 statement
 * shape, durelate's own routes, the schema document, the error body and the
 * caps. It is generated per request so the `servers` entry is the origin the
 * caller actually reached, which keeps a local stack and a deployment on the
 * same contract.
 */

import { WIRE_VERSION } from "./wire.ts";

const errorBody = {
  type: "object",
  required: ["errors"],
  properties: {
    errors: {
      type: "array",
      items: {
        type: "object",
        required: ["code", "message"],
        properties: {
          code: {
            type: "string",
            description:
              "Neo4j status code. The engine classifies its own failures (ADR-0502); " +
              "durelate adds boundary refusals in the same namespace.",
            examples: ["Neo.ClientError.Statement.SyntaxError"],
          },
          message: { type: "string" },
        },
      },
    },
  },
} as const;

const wireEnvelope = {
  type: "object",
  required: ["columns", "rows", "stats", "error"],
  properties: {
    columns: { type: "array", items: { type: "string" } },
    columnTypes: { type: "array", items: { type: "string" } },
    rows: { type: "array", items: { type: "object", additionalProperties: true } },
    stats: { type: "object", additionalProperties: { type: "number" } },
    notifications: { type: "array", items: { type: "object", additionalProperties: true } },
    elapsed_ms: { type: "number" },
    plan: { type: ["object", "null"], additionalProperties: true },
    error: { type: ["string", "null"] },
    errorCode: { type: "string" },
    errorGqlStatus: { type: "string" },
    errorStage: { type: "string", enum: ["compile", "runtime", "internal"] },
    errorRetryable: { type: "boolean" },
  },
} as const;

const schemaDocument = {
  type: "object",
  required: ["version", "graph", "element_types", "labels", "constraints", "indexes"],
  properties: {
    version: {
      type: "string",
      description:
        "sha256 over the schema-bearing parts of the document. Counts and generated_at are " +
        "excluded, so two reads of an unchanged schema agree.",
    },
    graph: { type: "string" },
    generated_at: { type: "integer" },
    engine: {
      type: "object",
      properties: { name: { const: "relate" }, version: { type: "string" } },
    },
    graph_type: {
      type: "object",
      description:
        "`SHOW CURRENT GRAPH TYPE` verbatim. `parsed: false` means the specification uses a " +
        "form this build does not read; the text is still authoritative.",
      properties: { specification: { type: "string" }, parsed: { type: "boolean" } },
    },
    element_types: {
      type: "object",
      description:
        "The grantable units. A node element type carries its implied labels; a relationship " +
        "element type carries its source and target node element types.",
      properties: {
        nodes: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "kind", "identifying_label", "labels", "properties"],
            properties: {
              id: { type: "string", examples: ["nt:Person"] },
              kind: { const: "node" },
              identifying_label: { type: "string" },
              labels: { type: "array", items: { type: "string" } },
              properties: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    key: { type: "string" },
                    type: { type: "string", examples: ["STRING", "ANY"] },
                    required: { type: "boolean" },
                  },
                },
              },
              declared: {
                type: "boolean",
                description:
                  "True when the graph type declares this element type. False when the label " +
                  "exists only in the catalog — no implied labels, no property types, no guessing.",
              },
            },
          },
        },
        relationships: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "kind", "type", "source", "target", "properties"],
            properties: {
              id: { type: "string", examples: ["rt:FOLLOWS"] },
              kind: { const: "relationship" },
              type: { type: "string" },
              source: { type: "array", items: { type: "string" } },
              target: { type: "array", items: { type: "string" } },
              properties: { type: "array", items: { type: "object", additionalProperties: true } },
              declared: { type: "boolean" },
            },
          },
        },
      },
    },
    labels: { type: "array", items: { type: "string" } },
    relationship_types: { type: "array", items: { type: "string" } },
    property_keys: { type: "array", items: { type: "string" } },
    constraints: { type: "array", items: { type: "object", additionalProperties: true } },
    indexes: { type: "array", items: { type: "object", additionalProperties: true } },
    ontology: {
      type: ["string", "null"],
      description: "The stored ontology document verbatim, when one has been set.",
    },
    counts: {
      type: "object",
      additionalProperties: { type: "integer" },
      description: "Only present with ?counts=true. Never part of `version`.",
    },
  },
} as const;

const auth = [{ owner: [] }, { data: [] }];

const tenantAuth = [{ tenant: [] }];
const operatorAuth = [{ operator: [] }];

const idPath = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
  description: "The graph id. Opaque, immutable, and the only address durelate uses.",
} as const;

const bodyLimit = {
  name: "maxBodyBytes",
  description: "Request bodies over this are refused with 413.",
} as const;

const snapshot = {
  type: "object",
  properties: {
    id: { type: "string" },
    graph: { type: "string" },
    tenant_id: { type: "string" },
    kind: { type: "string", enum: ["manual", "pre-import", "pre-delete"] },
    created_at: { type: "integer" },
    bytes: { type: "integer" },
    chunks: { type: "integer" },
    sha256: { type: "string" },
    r2_key: { type: ["string", "null"] },
  },
} as const;

const jsonBody = (schema: unknown) => ({
  required: true,
  content: { "application/json": { schema } },
});

const ok = (description: string, schema?: unknown) => ({
  description,
  ...(schema === undefined ? {} : { content: { "application/json": { schema } } }),
});

const errors = {
  "400": { description: "invalid request", content: { "application/json": { schema: errorBody } } },
  "401": { description: "unauthorized", content: { "application/json": { schema: errorBody } } },
  "403": { description: "forbidden", content: { "application/json": { schema: errorBody } } },
  "404": { description: "not found", content: { "application/json": { schema: errorBody } } },
  "409": { description: "conflict", content: { "application/json": { schema: errorBody } } },
  "413": { description: "too large", content: { "application/json": { schema: errorBody } } },
  "415": { description: "unsupported media type", content: { "application/json": { schema: errorBody } } },
  "429": { description: "too many open transactions", content: { "application/json": { schema: errorBody } } },
};

export const openapi = (origin: string) => ({
  openapi: "3.1.0",
  info: {
    title: "durelate",
    version: WIRE_VERSION,
    description:
      "Arbitrary numbers of durable Relate graphs on Cloudflare: one Durable Object per graph, " +
      "Cypher in and out over the Neo4j Query API v2 statement shape, snapshots archived in D1 " +
      "and mirrored in R2.",
  },
  servers: [{ url: origin }],
  components: {
    securitySchemes: {
      tenant: {
        type: "http",
        scheme: "bearer",
        description: "A tenant key (`tk_…`): mint and list graphs. Never reaches a graph.",
      },
      owner: {
        type: "http",
        scheme: "bearer",
        description: "A graph's owner token (`ok_…`): every control-plane verb on that graph.",
      },
      data: {
        type: "http",
        scheme: "bearer",
        description:
          "A data token (`dk_…`): statements only, with a mode (read / read_write) and caps.",
      },
      operator: {
        type: "http",
        scheme: "bearer",
        description: "The deployment's ADMIN_TOKEN. Disabled when unset.",
      },
    },
    schemas: { error: errorBody, envelope: wireEnvelope, schema: schemaDocument, snapshot },
    parameters: { id: idPath },
    headers: {
      wireVersion: {
        description: "The wire version this response was produced under.",
        schema: { type: "string" },
      },
    },
  },
  paths: {
    "/": {
      get: {
        summary: "Query API v2 discovery",
        description: "Public; answered before the registry gate so it survives an unavailable D1.",
        security: [],
        responses: { "200": ok("discovery document") },
      },
    },
    "/openapi.json": {
      get: { summary: "This document", security: [], responses: { "200": ok("OpenAPI 3.1") } },
    },
    "/service": {
      get: { summary: "The route map", security: [], responses: { "200": ok("route map") } },
    },
    "/tenants": {
      post: {
        summary: "Create a tenant (operator)",
        security: operatorAuth,
        requestBody: jsonBody({
          type: "object",
          required: ["name"],
          properties: { name: { type: "string", maxLength: 128 } },
        }),
        responses: {
          "201": ok("the tenant and its key, shown once", {
            type: "object",
            properties: { id: { type: "string" }, name: { type: "string" }, key: { type: "string" } },
          }),
          ...errors,
        },
      },
      get: {
        summary: "List tenants (operator)",
        security: operatorAuth,
        responses: { "200": ok("tenants"), ...errors },
      },
    },
    "/graphs": {
      post: {
        summary: "Mint a graph",
        description:
          "The token is returned once and stored only as a SHA-256 in the object. The row is " +
          "created `pending`, the object claimed, then the row flipped to `ready`.",
        security: tenantAuth,
        requestBody: jsonBody({
          type: "object",
          properties: {
            name: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{1,62}$" },
            engine: {
              type: "string",
              enum: ["relate", "pglite", "sqlite"],
              default: "relate",
              description:
                "Fixed at creation: it decides the store's format, the dialect the graph speaks " +
                "(`cypher`, `sqlite` or `postgres`) and the snapshot format it exports " +
                "(`DRLI1`, `SQLITE1` or `PGDATA1`).",
            },
          },
        }),
        responses: {
          "201": ok("the graph, its id and its owner token", {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: ["string", "null"] },
              engine: { type: "string", enum: ["relate", "pglite", "sqlite"] },
              token: { type: "string" },
              url: { type: "string" },
            },
          }),
          ...errors,
        },
      },
      get: {
        summary: "List this tenant's graphs (operator: every graph)",
        security: tenantAuth,
        responses: { "200": ok("graphs"), ...errors },
      },
    },
    "/graphs/{id}": {
      get: {
        summary: "Size and readiness",
        security: auth,
        parameters: [idPath],
        responses: { "200": ok("graph info"), ...errors },
      },
      patch: {
        summary: "Rename a graph (owner)",
        description: "The name is a D1 column; nothing in storage moves.",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          properties: { name: { type: ["string", "null"], pattern: "^[a-z0-9][a-z0-9_-]{1,62}$" } },
        }),
        responses: { "200": ok("renamed"), ...errors },
      },
      delete: {
        summary: "Archive, then destroy (owner)",
        description:
          "Writes a `pre-delete` snapshot before wiping the object, so a destroy is reversible " +
          "until the pre-image is purged.",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("destroyed, with the pre-image's id"), ...errors },
      },
    },
    "/graphs/{id}/query": {
      post: {
        summary: "One statement",
        security: auth,
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["cypher"],
          properties: {
            cypher: { type: "string" },
            params: { type: "object", additionalProperties: true },
            maxExecutionMs: { type: "integer", minimum: 1 },
            accessMode: { type: "string", enum: ["READ", "WRITE"] },
          },
        }),
        responses: { "200": ok("the engine's wire envelope", wireEnvelope), ...errors },
      },
    },
    "/graphs/{id}/script": {
      post: {
        summary: "Many statements, stopping at the first error",
        security: auth,
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["cypher"],
          properties: {
            cypher: { type: "string" },
            params: { type: "object", additionalProperties: true },
            maxExecutionMs: { type: "integer" },
          },
        }),
        responses: { "200": ok("one envelope per statement", { type: "array", items: wireEnvelope }), ...errors },
      },
    },
    "/graphs/{id}/schema": {
      get: {
        summary: "The versioned schema document",
        description:
          "Derived on read from `SHOW CURRENT GRAPH TYPE`, `SHOW CONSTRAINTS`, `SHOW INDEXES`, " +
          "the label/type/key procedures and `db.ontology.get`. The `x-durelate-schema-version` " +
          "header carries the content hash.",
        security: auth,
        parameters: [
          idPath,
          {
            name: "counts",
            in: "query",
            schema: { type: "boolean" },
            description: "Include per-element-type counts. A scan; off by default.",
          },
        ],
        responses: { "200": ok("schema document", schemaDocument), ...errors },
      },
    },
    "/graphs/{id}/audit": {
      get: {
        summary: "The query ring (owner)",
        description:
          "Newest first. Entries carry the statement's head and a hash of statement + parameters; " +
          "parameter values are never stored.",
        security: [{ owner: [] }],
        parameters: [
          idPath,
          { name: "since", in: "query", schema: { type: "integer" } },
          { name: "limit", in: "query", schema: { type: "integer", maximum: 1000 } },
        ],
        responses: { "200": ok("audit entries"), ...errors },
      },
    },
    "/graphs/{id}/events": {
      get: {
        summary: "Control-plane events (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("events"), ...errors },
      },
    },
    "/graphs/{id}/checkpoint": {
      post: {
        summary: "Fold the WAL (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("before / after / folded bytes"), ...errors },
      },
    },
    "/graphs/{id}/wipe": {
      post: {
        summary: "Archive, then empty the store (owner)",
        description:
          "Writes a `pre-delete` snapshot, then drops every table the engine owns. The id, the " +
          "tokens and the archive survive: a wipe empties the data, not the graph.",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("wiped, with the pre-image's id"), ...errors },
      },
    },
    "/graphs/{id}/export": {
      post: {
        summary: "Snapshot to D1 + R2 (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "201": ok("snapshot record", snapshot), ...errors },
      },
    },
    "/graphs/{id}/import": {
      post: {
        summary: "Restore a snapshot (owner)",
        description: "Archives a `pre-import` image of what it replaces.",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["snapshotId"],
          properties: { snapshotId: { type: "string" } },
        }),
        responses: { "200": ok("restored, with the pre-image's id"), ...errors },
      },
    },
    "/graphs/{id}/attach": {
      post: {
        summary: "Mount another database's snapshot (owner)",
        description:
          "The object fetches the peer's snapshot itself — egress belongs to the host, never to the " +
          "engine — and mounts it beside its own store. `writable: true` mounts it read-write, and " +
          "`POST /graphs/{id}/attach/{name}/flush` writes the result back to the peer. The peer must " +
          "be hosted by the same engine Worker, because an object is given the namespace that hosts " +
          "it and nothing else.",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["peer", "token"],
          properties: {
            peer: { type: "string", description: "the peer's database id" },
            token: { type: "string", description: "a credential for the peer: `dk_` to read, `ok_` to write" },
            as: { type: "string", description: "the alias to mount it under; defaults to the peer id" },
            writable: { type: "boolean", description: "mount read-write (requires the peer's owner token)" },
          },
        }),
        responses: { "200": ok("attached alias, tables, bytes"), ...errors },
      },
      get: {
        summary: "The mounted peers (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("attached aliases and mounts"), ...errors },
      },
    },
    "/graphs/{id}/attach/{name}": {
      delete: {
        summary: "Unmount a peer (owner)",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "name", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("detached"), ...errors },
      },
    },
    "/graphs/{id}/attach/{name}/flush": {
      post: {
        summary: "Write an attachment back to its owner (owner)",
        description:
          "Sends the mounted bytes to the peer's import route with a compare-and-swap on the hash it " +
          "was mounted from: if the peer changed in the meantime the write is refused with `409` " +
          "rather than overwriting it.",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "name", in: "path", required: true, schema: { type: "string" } }],
        requestBody: jsonBody({
          type: "object",
          required: ["token"],
          properties: { token: { type: "string", description: "the peer's owner token" } },
        }),
        responses: { "200": ok("flushed"), ...errors },
      },
    },
    "/quack": {
      post: {
        summary: "Quack protocol (peer token, inside the protocol)",
        description:
          "Quack's client posts to a fixed path on the host it was given and carries no graph in the " +
          "URL, so the graph arrives in an `x-durelate-graph` header that the client's secret adds " +
          "with `EXTRA_HTTP_HEADERS`. The body is the protocol: it is forwarded to the object " +
          "untouched, and the extension checks the peer's token itself. This route is therefore not " +
          "behind the graph's own credentials.",
        requestBody: {
          required: true,
          content: { "application/vnd.duckdb": { schema: { type: "string", format: "binary" } } },
        },
        responses: {
          "200": {
            description: "the protocol's answer",
            content: { "application/vnd.duckdb": { schema: { type: "string", format: "binary" } } },
          },
          ...errors,
        },
      },
    },
    "/graphs/{id}/quack/token": {
      get: {
        summary: "The token a peer must present (owner)",
        description:
          "Generated once and kept in the object. It is not a durelate credential: it never leaves " +
          "the quack protocol, and rotating it would break every existing peer.",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("token"), ...errors },
      },
    },
    "/graphs/{id}/peer": {
      post: {
        summary: "Give this database a live peer (owner, duckdb only)",
        description:
          "The scheme says which protocol. A `quack:` URL attaches the other object's own catalog, " +
          "with its transaction manager behind it, so a write lands there during the statement and a " +
          "rollback reaches it; `headers` carry whatever the host needs to route the request, which " +
          "for durelate is `X-Durelate-Graph`. An `http(s)://` graph URL installs a credential " +
          "scoped to it instead, so `cypher(url, statement)` can run on that graph — the statement " +
          "travels and nothing is copied. Neither is a mount (bytes) or a federated link (rows).",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["alias", "url", "token"],
          properties: {
            alias: { type: "string", description: "a SQL identifier to attach it under" },
            url: {
              type: "string",
              description:
                "a quack: URL (quack:example.workers.dev:443) to attach a catalog, " +
                "or a graph URL (https://…/graphs/g_…) to run Cypher on it",
            },
            token: { type: "string", description: "the peer's quack token, or the graph's credential" },
            headers: {
              type: "object",
              additionalProperties: { type: "string" },
              description: "extra HTTP headers on every request, e.g. X-Durelate-Graph",
            },
          },
        }),
        responses: { "200": ok("attached alias"), ...errors },
      },
      get: {
        summary: "The attached peers (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("peers"), ...errors },
      },
    },
    "/graphs/{id}/peer/{alias}": {
      delete: {
        summary: "Detach a peer (owner)",
        description: "Nothing is written back: the peer already has the writes.",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "alias", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("detached"), ...errors },
      },
    },
    "/graphs/{id}/federate": {
      post: {
        summary: "Link a live peer database (owner)",
        description:
          "A link holds no bytes: before each statement the host asks the peer for the rows of the " +
          "relations it mentions, and the peer answers from its own store. `engine` says which engine " +
          "hosts the peer, because an object is only given the namespaces bound to its Worker. The " +
          "token is the peer's own credential, held in memory for as long as the link lasts.",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          required: ["peer", "engine", "token"],
          properties: {
            peer: { type: "string", description: "the peer's database id" },
            engine: { type: "string", enum: ["relate", "pglite", "sqlite", "duckdb"] },
            token: { type: "string", description: "a credential for the peer" },
            as: { type: "string", description: "the alias to link it under; defaults to the peer id" },
            maxRows: { type: "integer", description: "rows one relation fetch may return" },
          },
        }),
        responses: { "200": ok("linked alias"), ...errors },
      },
      get: {
        summary: "The linked peers (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("links"), ...errors },
      },
    },
    "/graphs/{id}/federate/{name}": {
      delete: {
        summary: "Unlink a peer (owner)",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "name", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("unlinked"), ...errors },
      },
    },
    "/graphs/{id}/federate/{name}/apply": {
      post: {
        summary: "Apply a statement to a linked peer, once per row (owner)",
        description:
          "A federated relation is a table the host loaded, not a file the engine owns, so a write " +
          "cannot go through it. This sends the statement and the rows to the peer that owns them; " +
          "the peer runs it once per row inside one transaction when its engine has one, and answers " +
          "`atomic` to say whether it did.",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "name", in: "path", required: true, schema: { type: "string" } }],
        requestBody: jsonBody({
          type: "object",
          required: ["statement", "rows"],
          properties: {
            statement: { type: "string" },
            rows: { type: "array", items: {}, description: "one parameter array (or object) per row" },
          },
        }),
        responses: { "200": ok("applied / atomic"), ...errors },
      },
    },
    "/graphs/{id}/snapshots": {
      get: {
        summary: "Snapshot history (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("snapshots", { type: "array", items: snapshot }), ...errors },
      },
    },
    "/graphs/{id}/snapshots/{sid}": {
      get: {
        summary: "Download an image (owner)",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "sid", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          "200": {
            description: "the image",
            headers: { "x-durelate-sha256": { schema: { type: "string" } } },
            content: { "application/octet-stream": {} },
          },
          ...errors,
        },
      },
      delete: {
        summary: "Purge a snapshot (owner)",
        security: [{ owner: [] }],
        parameters: [idPath, { name: "sid", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("purged"), ...errors },
      },
    },
    "/graphs/{id}/tokens": {
      post: {
        summary: "Mint a data token (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        requestBody: jsonBody({
          type: "object",
          properties: {
            mode: { type: "string", enum: ["read", "read_write"] },
            maxRows: { type: "integer" },
            maxExecutionMs: { type: "integer" },
            expiresAt: { type: "integer", description: "epoch milliseconds" },
          },
        }),
        responses: {
          "201": ok("the token, shown once", {
            type: "object",
            properties: { id: { type: "string" }, token: { type: "string" }, mode: { type: "string" } },
          }),
          ...errors,
        },
      },
      get: {
        summary: "List data tokens (owner)",
        security: [{ owner: [] }],
        parameters: [idPath],
        responses: { "200": ok("tokens (never their secrets)"), ...errors },
      },
    },
    "/graphs/{id}/tokens/{tid}": {
      delete: {
        summary: "Revoke a data token (owner)",
        security: [{ owner: [] }],
        parameters: [
          idPath,
          { name: "tid", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: { "200": ok("revoked"), ...errors },
      },
    },
    "/db/{id}/query/v2": {
      post: {
        summary: "Query API v2 statement",
        description:
          "`maxExecutionTime` is milliseconds and is clamped by the credential's budget and the " +
          "deployment's ceiling.",
        security: auth,
        parameters: [idPath],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["statement"],
                properties: {
                  statement: { type: "string" },
                  parameters: {
                    oneOf: [
                      { type: "object", additionalProperties: true },
                      { type: "array", items: {} },
                    ],
                    description:
                      "Cypher parameters are named (an object); SQL's are positional (an array). " +
                      "The engine binds whichever its dialect takes.",
                  },
                  dialect: {
                    type: "string",
                    enum: ["cypher", "postgres", "sqlite"],
                    description:
                      "Optional assertion. The graph's dialect is fixed by its engine; a mismatch " +
                      "is refused with `Neo.ClientError.Request.Invalid`.",
                  },
                  maxExecutionTime: { type: "integer", description: "milliseconds" },
                },
              },
            },
            "application/vnd.neo4j.query": { schema: { type: "object" } },
          },
        },
        responses: {
          "200": ok("data.fields / data.values", {
            type: "object",
            properties: {
              data: {
                type: "object",
                properties: {
                  fields: { type: "array", items: { type: "string" } },
                  values: { type: "array", items: { type: "array" } },
                },
              },
            },
          }),
          ...errors,
        },
      },
    },
    "/db/{id}/query/v2/tx": {
      post: {
        summary: "Begin a managed transaction",
        security: auth,
        parameters: [idPath],
        responses: {
          "201": ok("the transaction block", {
            type: "object",
            properties: {
              transaction: {
                type: "object",
                properties: { id: { type: "string" }, expires: { type: "string" } },
              },
            },
          }),
          ...errors,
        },
      },
    },
    "/db/{id}/query/v2/tx/{tx}": {
      post: {
        summary: "Run in a transaction (empty body: keep alive)",
        security: auth,
        parameters: [idPath, { name: "tx", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("the transaction block"), ...errors },
      },
      delete: {
        summary: "Roll back",
        security: auth,
        parameters: [idPath, { name: "tx", in: "path", required: true, schema: { type: "string" } }],
        responses: { "202": ok("rolled back"), ...errors },
      },
    },
    "/db/{id}/query/v2/tx/{tx}/commit": {
      post: {
        summary: "Commit (optionally with a final statement)",
        security: auth,
        parameters: [idPath, { name: "tx", in: "path", required: true, schema: { type: "string" } }],
        responses: { "200": ok("committed"), ...errors },
      },
    },
  },
  "x-durelate": {
    wire_version: WIRE_VERSION,
    limits: {
      note: "Operator-set; a data token may narrow them, never widen them.",
      maxRows: "MAX_ROWS (default 10 000)",
      maxEnvelopeBytes: "MAX_ENVELOPE_BYTES (default 4 MiB)",
      maxBodyBytes: "MAX_BODY_BYTES (default 1 MiB)",
      maxExecutionMs: "MAX_EXECUTION_MS (default 30 000)",
      maxImportBytes: "MAX_IMPORT_BYTES (default 64 MiB)",
      txIdleMs: "TX_IDLE_MS (default 60 000)",
    },
    bodyLimit,
  },
});
