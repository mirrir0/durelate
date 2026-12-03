/**
 * The two tells PGlite's glue reads before PostgreSQL starts.
 *
 * Both were production-only failures: the test config used to rewrite them away
 * at build time, so the suite took a different path from the deployment and saw
 * neither. They are now handled at runtime by `pglite-node-hide.ts`, and this
 * test holds that module to its contract without needing a Worker.
 */

import { describe, expect, it } from "vitest";

const load = async () => {
  // The module runs for its side effect on import, so each case needs a fresh one.
  const path = "../../src/engines/pglite-node-hide.ts";
  return await import(`${path}?${Math.random()}`);
};

describe("pglite's environment tells", () => {
  it("removes the Node version the glue uses to detect Node", async () => {
    const proc = { versions: { node: "22.23.4", v8: "12" } };
    (globalThis as { process?: unknown }).process = proc;
    await load();
    expect(proc.versions).toEqual({ v8: "12" });
    delete (globalThis as { process?: unknown }).process;
  });

  it("supplies the location the glue reads on the worker path", async () => {
    const globals = globalThis as { location?: { href: string } };
    const before = globals.location;
    delete globals.location;
    await load();
    expect(globals.location?.href).toBe("file:///bundle/pglite.js");
    globals.location = before;
  });

  it("leaves an existing location alone", async () => {
    const globals = globalThis as { location?: { href: string } };
    globals.location = { href: "https://example.test/worker.js" };
    await load();
    expect(globals.location.href).toBe("https://example.test/worker.js");
    delete globals.location;
  });
});
