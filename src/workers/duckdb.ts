/**
 * The `duckdb` engine Worker.
 *
 * DuckDB's module is the largest of the four, and it is also the only engine
 * that can mount another database — so this script is the one where two graphs
 * can be joined in a single statement. Nothing about that is special here: the
 * host fetches the peer's snapshot and hands the bytes over.
 */

import { registerEngine } from "../engines/index.ts";
import { DuckdbEngine } from "../engines/duckdb.ts";

registerEngine("duckdb", (storage, id) => DuckdbEngine.open(storage as never, id));

export { Graph } from "../graph-do.ts";

export default {
  fetch: () => new Response("durelate engine worker: duckdb\n", { status: 404 }),
};
