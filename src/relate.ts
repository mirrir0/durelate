/**
 * The Relate engine, loaded once per isolate and opened once per Durable
 * Object.
 *
 * `@relate/relate-wasm` is the upstream WASM bundle, vendored into
 * `src/relate-wasm/` by `scripts/sync-wasm.sh` and rebuilt with four small
 * patches (`patches/`), each verified by `pnpm wasm:verify`:
 *
 *   0001  checkpoint()                  — fold the WAL on the host's schedule
 *   0002  statement deadline on wasm    — an inline clock at the cancel points
 *   0003  the classified error envelope — errorCode / gqlStatus / stage
 *   0004  managed transactions          — begin / run / commit / rollback
 *
 * It is otherwise used unmodified: the durable store is `opfs://<id>`, and
 * {@link ./opfs-shim.ts} is what makes that URI resolve against Durable Object
 * SQLite.
 */

import { initSync, RelateDb } from "./relate-wasm/relate.js";
import wasmModule from "./relate-wasm/relate_bg.wasm";
import { GRAPH_ID } from "./ids.ts";
import { installDurableOpfs, type ShimStorage } from "./opfs-shim.ts";

export type { RelateDb };

let initialized = false;

/**
 * Compile-once per isolate. Workers forbid building modules at runtime, so
 * the module is a statically imported `CompiledWasm` and goes straight to
 * `initSync`.
 */
function ensureWasm(): void {
  if (initialized) return;
  initSync({ module: wasmModule });
  initialized = true;
}

/**
 * The preview features a graph is opened with.
 *
 * `ontology` unlocks `db.ontology.*` — the stored, declared graph type the
 * schema document returns verbatim when one has been set. Without it the
 * procedures refuse with a typed error and the document's `ontology` is null.
 */
const PREVIEW = "ontology";

/**
 * Opening reads a module-global (`navigator.storage`) that the bundled
 * snippet consults *during* `prepareOpfs`, and Durable Objects of one class
 * share an isolate. Serialising every open keeps that global pointing at the
 * right storage for the duration of its own prepare; once `open` resolves the
 * engine holds its handles directly and never reads the global again.
 */
let openChain: Promise<unknown> = Promise.resolve();

/**
 * Graph ids double as the OPFS store name, so they share its grammar. The id
 * is opaque and immutable; the human name lives in D1 and never reaches
 * storage.
 */
export function isValidGraphName(name: string): boolean {
  return GRAPH_ID.test(name);
}

/** Open (or create) the durable store for one graph. */
export function openGraph(storage: ShimStorage, id: string): Promise<RelateDb> {
  const run = openChain.then(async () => {
    ensureWasm();
    installDurableOpfs(storage);
    return await RelateDb.open(`opfs://${id}`, null, PREVIEW);
  });
  openChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export { parseEnvelope } from "./wire.ts";
export type { WireEnvelope } from "./wire.ts";
