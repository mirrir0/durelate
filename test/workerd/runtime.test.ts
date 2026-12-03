/**
 * What this runtime can and cannot host.
 *
 * These are facts the engine choices rest on, so they are asserted rather than
 * assumed. If a future runtime changes one of them, the suite should say so
 * before a design quietly stops being valid.
 */

import { describe, expect, it } from "vitest";

describe("runtime capabilities", () => {
  it("has shared memory and Atomics", () => {
    const buffer = new SharedArrayBuffer(8);
    const view = new Int32Array(buffer);
    Atomics.store(view, 0, 7);
    expect({ shared: typeof SharedArrayBuffer, atomics: typeof Atomics, value: Atomics.load(view, 0) }).toEqual({
      shared: "function",
      atomics: "object",
      value: 7,
    });
  });

  it("has no way to spawn a thread", () => {
    // Shared memory without a worker constructor cannot produce a pthread:
    // emscripten spawns one `new Worker` per thread, and there is none here.
    // So a multithreaded wasm build cannot start, whatever storage it is given.
    expect(typeof Worker).toBe("undefined");
  });

  it("has JSPI, which is how synchronous wasm suspends on async I/O", () => {
    const wasm = WebAssembly as unknown as Record<string, unknown>;
    expect(typeof wasm.Suspending).toBe("function");
    expect(typeof wasm.promising).toBe("function");
  });
});
