/**
 * The engine registry.
 *
 * One place that maps a kind to a constructor, so the host never branches on
 * which engine it is holding. Adding an engine is a line here and a module
 * beside it; nothing in `graph-do.ts` learns its name.
 */

import { PgliteEngine } from "./pglite.ts";
import { RelateEngine } from "./relate.ts";
import { SqliteEngine } from "./sqlite.ts";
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

export async function openEngine(
  kind: EngineKind,
  storage: EngineStorage,
  id: string,
): Promise<GraphEngine> {
  switch (kind) {
    case "relate":
      return await RelateEngine.open(storage as never, id);
    case "sqlite":
      return new SqliteEngine(storage);
    case "pglite":
      return await PgliteEngine.open(storage as never, id);
  }
}

export { PgliteEngine } from "./pglite.ts";
export { RelateEngine } from "./relate.ts";
export { SqliteEngine } from "./sqlite.ts";
export * from "./types.ts";
