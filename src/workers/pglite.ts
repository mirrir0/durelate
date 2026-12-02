/** The `pglite` engine Worker: PostgreSQL 18 compiled to wasm, and nothing else. */

import { registerEngine } from "../engines/index.ts";
import { PgliteEngine } from "../engines/pglite.ts";

registerEngine("pglite", (storage, id) => PgliteEngine.open(storage as never, id));

export { Graph } from "../graph-do.ts";

export default {
  fetch: () => new Response("durelate engine worker: pglite\n", { status: 404 }),
};
