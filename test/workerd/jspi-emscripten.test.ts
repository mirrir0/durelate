/**
 * How emscripten wires JSPI, which is what makes the HTTP transport possible.
 *
 * Three facts, each of which the design depends on, asserted against a real emcc
 * build (`-sJSPI -sJSPI_EXPORTS=run,maybe`, one `__asyncjs__` import):
 *
 *   1. an import named `__asyncjs__*` is wrapped with WebAssembly.Suspending;
 *   2. an export named in JSPI_EXPORTS suspends and resolves through a promise;
 *   3. a JSPI_EXPORTS export returns a promise even when it never suspends.
 *
 * The third is why there are two query entry points rather than one. If a listed
 * export resolved synchronously when nothing suspended, every statement could go
 * through a single export; it does not, so the synchronous entry point stays
 * separate and only peer-reaching statements take the async one.
 */

import { describe, expect, it } from "vitest";
// @ts-expect-error - generated emscripten module, no types
import createModule from "./fixtures/jspi-lib/t3.mjs";
import wasmModule from "./fixtures/jspi-lib/t3.wasm";

const load = () =>
  createModule({
    instantiateWasm(imports: WebAssembly.Imports, success: (i: WebAssembly.Instance) => void) {
      WebAssembly.instantiate(wasmModule, imports).then((instance) => success(instance));
      return {};
    },
  });

const isPromise = (value: unknown): boolean =>
  typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

describe("emscripten JSPI wiring", () => {
  it("suspends a listed export on an async import", { timeout: 30_000 }, async () => {
    const mod = await load();
    const pending = mod._run(20);
    expect(isPromise(pending)).toBe(true);
    // the import doubles its argument and the export adds one
    expect(await pending).toBe(41);
  });

  it("returns a promise from a listed export even when it never suspends", { timeout: 30_000 }, async () => {
    const mod = await load();
    const pending = mod._maybe(20);
    expect(isPromise(pending)).toBe(true);
    expect(await pending).toBe(21);
  });

  it("leaves an unlisted export synchronous", { timeout: 30_000 }, async () => {
    const mod = await load();
    // `plain` is not in JSPI_EXPORTS, so it must still be an ordinary call.
    expect(mod._plain(20)).toBe(21);
  });
});
