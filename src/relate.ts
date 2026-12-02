/**
 * The Relate engine, loaded once per isolate and opened once per Durable
 * Object.
 *
 * `@relate/relate-wasm` is the upstream WASM bundle, vendored into
 * `src/relate-wasm/` by `scripts/sync-wasm.sh`. It is used unmodified: the
 * durable store is `opfs://<name>`, and {@link ./opfs-shim.ts} is what makes
 * that URI resolve against Durable Object SQLite.
 */

import { initSync, RelateDb } from "./relate-wasm/relate.js";
import wasmModule from "./relate-wasm/relate_bg.wasm";
import { installDurableOpfs, type ShimStorage } from "./opfs-shim.ts";

export type { RelateDb };

let initialized = false;

/** Compile-once per isolate. Workers forbid building modules at runtime, so
 *  the module is a statically imported `CompiledWasm` and goes straight to
 *  `initSync`. */
function ensureWasm(): void {
  if (initialized) return;
  initSync({ module: wasmModule });
  initialized = true;
}

/**
 * Opening reads a module-global (`navigator.storage`) that the bundled
 * snippet consults *during* `prepareOpfs`, and Durable Objects of one class
 * share an isolate. Serialising every open keeps that global pointing at the
 * right storage for the duration of its own prepare; once `open` resolves the
 * engine holds its handles directly and never reads the global again.
 */
let openChain: Promise<unknown> = Promise.resolve();

/** Graph names double as the OPFS store name, so they share its grammar. */
export const GRAPH_NAME = /^[a-z0-9][a-z0-9_-]{1,62}$/;

export function isValidGraphName(name: string): boolean {
  return GRAPH_NAME.test(name);
}

/** Open (or create) the durable store for one graph. */
export function openGraph(storage: ShimStorage, name: string): Promise<RelateDb> {
  const run = openChain.then(async () => {
    ensureWasm();
    installDurableOpfs(storage);
    return await RelateDb.open(`opfs://${name}`, null, null);
  });
  openChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** The wire envelope every surface returns, as far as durelate reads it. */
export interface WireEnvelope {
  columns: string[];
  columnTypes: string[];
  rows: Array<Record<string, unknown>>;
  stats: Record<string, number>;
  error: string | null;
  elapsed_ms: number;
}

export const parseEnvelope = (json: string): WireEnvelope => JSON.parse(json) as WireEnvelope;
