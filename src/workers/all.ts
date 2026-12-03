/**
 * Every engine in one script — local development and the test suite.
 *
 * Production deploys one Worker per engine family (`src/workers/<kind>.ts`)
 * and the control plane binds to each one's `Graph` class across scripts. This
 * entry exists so `wrangler dev` and `vitest` can run the whole host without
 * four Workers and five bindings; the code path is the same, only the namespace
 * the control plane reaches for differs.
 */

import { DuckdbEngine } from "../engines/duckdb.ts";
import { registerEngine } from "../engines/index.ts";
import { PgliteEngine } from "../engines/pglite.ts";
import { RelateEngine } from "../engines/relate.ts";
import { SqliteEngine } from "../engines/sqlite.ts";

registerEngine("relate", (storage, id) => RelateEngine.open(storage as never, id));
registerEngine("pglite", (storage, id) => PgliteEngine.open(storage as never, id));
registerEngine("sqlite", async (storage) => new SqliteEngine(storage as never));
registerEngine("duckdb", (storage, id) => DuckdbEngine.open(storage as never, id));

export { default } from "../worker.ts";
export { Graph } from "../graph-do.ts";
