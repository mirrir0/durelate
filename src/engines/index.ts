/**
 * The engine registry.
 *
 * A Worker ships the engines it registers, and no others: the wasm each engine
 * needs is bundled only where that engine is hosted. Production deploys one
 * Worker per engine family and the control plane binds to each one's `Graph`
 * class across scripts; `src/workers/all.ts` registers every engine so local
 * development and the test suite can run the whole host in a single script.
 *
 * Nothing in `graph-do.ts` learns an engine's name: it asks the registry.
 */

import type { EngineKind, GraphEngine } from "./types.ts";

export interface EngineStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): {
      toArray(): Array<Record<string, unknown>>;
      raw(): unknown[][];
      readonly columnNames: string[];
      readonly rowsRead: number;
      readonly rowsWritten: number;
    };
  };
  transactionSync<T>(fn: () => T): T;
}

export type EngineFactory = (storage: EngineStorage, id: string) => Promise<GraphEngine>;

const factories = new Map<EngineKind, EngineFactory>();

/** Register an engine for this Worker. Last registration wins. */
export function registerEngine(kind: EngineKind, factory: EngineFactory): void {
  factories.set(kind, factory);
}

/** The engines this Worker can open. */
export function hostedEngines(): EngineKind[] {
  return [...factories.keys()];
}

export async function openEngine(
  kind: EngineKind,
  storage: EngineStorage,
  id: string,
): Promise<GraphEngine> {
  const factory = factories.get(kind);
  if (!factory) {
    throw new Error(
      `durelate: this Worker does not host the '${kind}' engine ` +
        `(hosted: ${hostedEngines().join(", ") || "none"})`,
    );
  }
  return await factory(storage, id);
}

// Deliberately no `export * from "./relate.ts"`: a re-export is a runtime
// import, and it would pull every engine's wasm into every Worker's bundle —
// which is the one thing the per-engine split exists to prevent. Workers import
// the engine they host directly.
export * from "./types.ts";
