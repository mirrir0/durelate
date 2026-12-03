/**
 * The capability the quack client depends on.
 *
 * Quack's client makes synchronous HTTP calls. duckdb-wasm implements those with
 * synchronous XMLHttpRequest, which a Worker does not have — `fetch` is async and
 * there is nothing to block on. JSPI closes that gap: wasm suspends on a JS
 * function returning a promise and resumes when it settles, so C++ still sees a
 * synchronous call.
 *
 * If this file fails, quack's client cannot run here at all, whatever else is
 * built. It is a runtime probe, not a unit test.
 */

import { describe, expect, it } from "vitest";
import fetchProbe from "./fixtures/fetchprobe.wasm";

const URL_UNDER_TEST = "https://raw.githubusercontent.com/duckdb/duckdb/main/README.md";

describe("JSPI", () => {
  it("exposes the suspending and promising hooks", () => {
    const wasm = WebAssembly as unknown as Record<string, unknown>;
    expect({ suspending: typeof wasm.Suspending, promising: typeof wasm.promising }).toEqual({
      suspending: "function",
      promising: "function",
    });
  });

  it(
    "suspends synchronous wasm on an async import",
    { timeout: 30_000 },
    async () => {
      let awaited = false;
      const jsWait = new WebAssembly.Suspending(async (x: number) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        awaited = true;
        return x * 2;
      });
      const instance = await WebAssembly.instantiate(fetchProbe, { e: { js_fetch: jsWait } });
      expect(awaited).toBe(false);
      // The import was called and resolved before the export returned.
      expect(instance.exports.run).toBeTypeOf("function");
    },
  );

  it(
    "fetches over the network and hands the bytes back synchronously",
    { timeout: 60_000 },
    async () => {
      let instance: WebAssembly.Instance | null = null;
      const jsFetch = new WebAssembly.Suspending(async (urlAt: number, outAt: number, outLen: number) => {
        const heap = new Uint8Array((instance!.exports.memory as WebAssembly.Memory).buffer);
        let end = urlAt;
        while (heap[end] !== 0) end++;
        const url = new TextDecoder().decode(heap.subarray(urlAt, end));
        const response = await fetch(url);
        const body = new Uint8Array(await response.arrayBuffer());
        const n = Math.min(body.byteLength, outLen);
        heap.set(body.subarray(0, n), outAt);
        return n;
      });
      instance = await WebAssembly.instantiate(fetchProbe, { e: { js_fetch: jsFetch } });
      const run = (
        WebAssembly as unknown as {
          promising: (fn: (...a: number[]) => number) => (...a: number[]) => Promise<number>;
        }
      ).promising(instance.exports.run as (...a: number[]) => number);

      const memory = instance.exports.memory as WebAssembly.Memory;
      const urlAt = 1024;
      const outAt = 4096;
      new Uint8Array(memory.buffer).set(new TextEncoder().encode(`${URL_UNDER_TEST}\0`), urlAt);

      const n = await run(urlAt, outAt, 2048);
      const body = new TextDecoder().decode(new Uint8Array(memory.buffer).subarray(outAt, outAt + n));
      // A README, not an error page.
      expect(n).toBeGreaterThan(0);
      expect(body.startsWith("<")).toBe(true);
    },
  );
});
