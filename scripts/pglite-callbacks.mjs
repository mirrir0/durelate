/**
 * Generate the two wasm trampolines Emscripten needs and Workers forbid it
 * from compiling.
 *
 * Emscripten's `addFunction` wraps a JS callback as a wasm table entry by
 * building a one-import, one-export module *at runtime*
 * (`convertJsFunctionToWasm` → `new WebAssembly.Module(bytes)`). workerd refuses
 * runtime compilation, so PGlite cannot initialise. Only *compilation* is
 * forbidden: instantiation is not. So the two modules are compiled here, at
 * build time, and instantiated per callback at runtime.
 *
 * Signatures: `pi` is (i32) → i32, `ppp` and `iii` are (i32, i32) → i32.
 * PGlite uses no other shape at start-up; `installCallbacks` throws by name if
 * a new one ever appears, which is the signal to add it here.
 */
import { writeFile } from "node:fs/promises";

const type = (argc) => [1, 0x60, argc, ...Array(argc).fill(0x7f), 1, 0x7f];

const module = (argc) => {
  const section = type(argc);
  const bytes = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, section.length, ...section,
    2, 7, 1, 1, 101, 1, 102, 0, 0,
    7, 5, 1, 1, 102, 0, 0,
  ]);
  if (!WebAssembly.validate(bytes)) throw new Error(`invalid callback adapter for ${argc} args`);
  return bytes;
};

for (const argc of [1, 2]) {
  await writeFile(new URL(`../src/pglite-wasm/callback-${argc}.wasm`, import.meta.url), module(argc));
}
console.log("wrote callback-1.wasm, callback-2.wasm");
