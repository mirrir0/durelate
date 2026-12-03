/**
 * The emscripten glue for the vendored DuckDB module.
 *
 * `duckdb-base.js` is upstream's generated glue with one line appended
 * (`export default DuckDB;`) — see `README.md`. Only the parts this repo calls
 * are typed here; the module object is emscripten's, so the rest is reachable
 * and untyped rather than declared and wrong.
 */
export interface DuckDBWasmModule {
  /** The wasm linear memory. Emscripten keeps the other typed views private. */
  HEAPU8: Uint8Array;

  _malloc(size: number): number;
  _free(ptr: number): void;

  stackSave(): number;
  stackAlloc(size: number): number;
  stackRestore(ptr: number): void;

  ccall(
    name: string,
    returnType: string | null,
    argTypes: string[],
    args: unknown[],
  ): unknown;
}

export interface DuckDBWasmOptions {
  /**
   * Called by the glue with the import object it needs; we instantiate the
   * module binding we already have instead of letting it fetch one.
   */
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    receiveInstance: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
  ) => WebAssembly.Exports;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  noInitialRun?: boolean;
}

declare const createDuckDB: (options?: DuckDBWasmOptions) => Promise<DuckDBWasmModule>;
export default createDuckDB;
