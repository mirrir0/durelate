declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

// Binary assets bundled as `Data` (see the `rules` in wrangler.jsonc).
declare module "*.data" {
  const bytes: ArrayBuffer;
  export default bytes;
}
