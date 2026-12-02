/** The `sqlite` engine Worker: the object's own storage, exposed as a SQL source. */

import { registerEngine } from "../engines/index.ts";
import { SqliteEngine } from "../engines/sqlite.ts";

registerEngine("sqlite", async (storage) => new SqliteEngine(storage as never));

export { Graph } from "../graph-do.ts";

export default {
  fetch: () => new Response("durelate engine worker: sqlite\n", { status: 404 }),
};
