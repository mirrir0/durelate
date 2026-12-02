import type { Graph } from "./graph-do.ts";

type Namespace = DurableObjectNamespace<Graph>;

/**
 * The Worker's bindings. Kept hand-written rather than inferred from the Stack
 * so the runtime files do not import `alchemy.run.ts` (which would pull the
 * whole provider graph into the bundle).
 */
export interface Env {
  /** D1: tenants, the graph index, the snapshot archive, control events. */
  DB: D1Database;
  /** R2: the bulk mirror for snapshot bodies. */
  SNAPSHOTS: R2Bucket;
  /**
   * One namespace per engine family, each hosted by that engine's Worker.
   *
   * `GRAPH` is the single-Worker shape used by `wrangler dev` and the test
   * suite, where every engine is registered in one script. Production binds
   * `GRAPH_RELATE`, `GRAPH_PGLITE`, … across scripts instead.
   */
  GRAPH?: Namespace;
  GRAPH_RELATE?: Namespace;
  GRAPH_PGLITE?: Namespace;
  GRAPH_SQLITE?: Namespace;
  GRAPH_DUCKDB?: Namespace;
  /**
   * Enables the operator routes: `POST /tenants`, `GET /tenants`,
   * `GET /graphs` (every tenant's graphs), and `POST /graphs/:id/prune`.
   * Unset disables them, so a deployment without one has no operator surface.
   */
  ADMIN_TOKEN?: string;
  /** Rows one statement may return. Default 10 000. */
  MAX_ROWS?: string;
  /** Serialized bytes one envelope may occupy. Default 4 MiB. */
  MAX_ENVELOPE_BYTES?: string;
  /** Bytes one request body may occupy. Default 1 MiB. */
  MAX_BODY_BYTES?: string;
  /** Milliseconds one statement may run. Default 30 000. */
  MAX_EXECUTION_MS?: string;
  /** Bytes one snapshot import may occupy. Default 64 MiB. */
  MAX_IMPORT_BYTES?: string;
  /** Milliseconds an idle managed transaction survives. Default 60 000. */
  TX_IDLE_MS?: string;
}
