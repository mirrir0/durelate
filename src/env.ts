import type { Graph } from "./graph-do.ts";

/**
 * The Worker's bindings. Kept hand-written rather than inferred from the
 * Stack so the runtime files do not import `alchemy.run.ts` (which would
 * pull the whole provider graph into the bundle).
 */
export interface Env {
  /** D1: the graph index and the snapshot archive. */
  DB: D1Database;
  /** R2: the bulk mirror for snapshot bodies. */
  SNAPSHOTS: R2Bucket;
  /** The Durable Object namespace; one object per graph. */
  GRAPH: DurableObjectNamespace<Graph>;
  /** When set, enables `GET /graphs` (the index of every graph name). */
  ADMIN_TOKEN?: string;
}
