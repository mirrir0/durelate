import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * The in-workerd layer: real Durable Object SQLite, the real vendored wasm, the
 * real Worker routing. `wrangler.jsonc` supplies the bindings.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  // PGlite's Emscripten glue sniffs for Node. Workers are not Node: with
  // `process.versions.node` defined away it takes the browser path, which is
  // the one that uses the filesystem we hand it.
  define: {
    "process.versions.node": "undefined",
    "self.location.href": '"file:///pglite/dist/index.js"',
    "import.meta.url": '"file:///pglite/dist/index.js"',
  },
  test: {
    include: ["test/workerd/**/*.test.ts"],
    // DuckDB's 26 MB module takes the bundler about five minutes per run, so it
    // gets its own command rather than taxing every other test.
    exclude: ["test/workerd/duckdb.test.ts"],
    testTimeout: 60_000,
  },
});
