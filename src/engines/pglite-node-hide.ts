/**
 * Stop PGlite's glue from thinking it is running under Node.
 *
 * The glue decides its environment when it is evaluated, and one of the tells is
 * `process.versions.node`. A Worker has a `process` polyfill (Node 22, from
 * `nodejs_compat`) that is close enough to fool it — and the Node path reaches
 * for `process.binding`, which workerd does not implement, so every statement
 * fails with
 *
 *   The process.binding method is not implemented
 *
 * before PostgreSQL is even initialised.
 *
 * This module exists only for its side effect, and it is imported **before**
 * `@electric-sql/pglite` in `pglite.ts`. ESM evaluates a module's dependencies
 * in the order they are declared, so the tell is gone by the time the glue reads
 * it. A dynamic `import()` would do the same job in Node, but a bundled Worker
 * cannot load a chunk at runtime — it fails with a URL error instead.
 *
 * The test suite never saw any of this: the vitest config rewrites
 * `process.versions.node` to `undefined` at build time, so the glue took the
 * browser path there and the Node path only in production.
 */

const proc = (globalThis as { process?: { versions?: Record<string, unknown> } }).process;
if (proc?.versions) {
  try {
    delete proc.versions.node;
  } catch {
    // A frozen `versions` would leave the glue on the Node path. Nothing can be
    // done about it here, and throwing would stop the engine from loading at all.
  }
}

/**
 * The second tell: a Worker has `self` but no `self.location`, and the glue reads
 * `self.location.href` to find its script directory. It only does that on the
 * worker path, which is the path it should take — so the location is supplied
 * rather than the detection defeated.
 *
 * The value is never used: every artifact is handed over as a module or a blob,
 * so nothing is ever fetched relative to it.
 */
const globals = globalThis as { location?: unknown };
if (globals.location === undefined) {
  try {
    Object.defineProperty(globalThis, "location", {
      value: { href: "file:///bundle/pglite.js" },
      configurable: true,
      writable: true,
    });
  } catch {
    // Nothing to do: the glue will fail to find its directory and say so.
  }
}

export {};
