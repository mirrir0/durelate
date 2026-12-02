/**
 * The `relate` engine Worker.
 *
 * One Worker per engine family: this script ships Relate's wasm and nothing
 * else, so a graph's engine never taxes another engine's bundle or cold start.
 * The control plane binds to this Worker's `Graph` class across scripts.
 */

import { registerEngine } from "../engines/index.ts";
import { RelateEngine } from "../engines/relate.ts";

registerEngine("relate", (storage, id) => RelateEngine.open(storage as never, id));

export { Graph } from "../graph-do.ts";

export default {
  fetch: () => new Response("durelate engine worker: relate\n", { status: 404 }),
};
