import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/**
 * durelate — arbitrary numbers of durable Relate graphs on Cloudflare.
 *
 *   R2 Bucket      snapshot mirror (bulk bytes)
 *   D1 Database    tenants, graph index, snapshot archive, control events
 *   DurableObject  one object per graph; owns the engine, the tokens, the
 *                  transaction registry and the audit ring
 *   Worker         the control plane: routing, minting, snapshots
 *
 * State is the Cloudflare state store (a small Worker the first deploy
 * bootstraps), so a deploy is reproducible from any machine — including CI,
 * where nothing but a Cloudflare token exists. `DURELATE_STATE=local` switches
 * to `.alchemy/state` for a laptop that would rather not bootstrap one.
 */

/** `DURELATE_X` in the shell → `X` in the Worker's bindings. */
const fromEnv = (binding: string): Record<string, string> => {
  const value = process.env[`DURELATE_${binding}`];
  return value ? { [binding]: value } : {};
};

export default Alchemy.Stack(
  "Durelate",
  {
    providers: Cloudflare.providers(),
    state: process.env.DURELATE_STATE === "local" ? Alchemy.localState() : Cloudflare.state(),
  },
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.Bucket("Bucket");
    const registry = yield* Cloudflare.D1.Database("Registry");
    const graph = Cloudflare.DurableObject("Graph");

    const api = yield* Cloudflare.Worker("Api", {
      main: "./src/worker.ts",
      compatibility: { date: "2026-11-02" },
      // The engine assets are binary: PGlite's wasm, its filesystem bundle and
      // the blank cluster. They ship as their own modules, exactly as the
      // wrangler `rules` declare them for `dev`.
      rules: [
        { type: "CompiledWasm", globs: ["**/*.wasm"] },
        { type: "Data", globs: ["**/*.data"] },
      ],
      // PGlite's Emscripten glue resolves its default asset URLs against
      // `import.meta.url` and sniffs for Node via `process.versions.node`.
      // Neither exists in a Worker, and every asset is passed explicitly, so
      // both are defined away — the treatment the PGlite docs prescribe.
      build: {
        input: {
          transform: {
            define: {
              "process.versions.node": "undefined",
              "import.meta.url": '"file:///pglite/index.js"',
              "self.location.href": '"file:///pglite/index.js"',
            },
          },
        },
      },
      env: {
        DB: registry,
        SNAPSHOTS: bucket,
        GRAPH: graph,
        // Operator surface: `POST /tenants`, `GET /graphs`, prune. Unset
        // disables it — which also means no tenant can be created, so a real
        // deployment sets it.
        ...fromEnv("ADMIN_TOKEN"),
        // Caps. Each is a ceiling a data token may narrow, never widen.
        ...fromEnv("MAX_ROWS"),
        ...fromEnv("MAX_ENVELOPE_BYTES"),
        ...fromEnv("MAX_BODY_BYTES"),
        ...fromEnv("MAX_EXECUTION_MS"),
        ...fromEnv("MAX_IMPORT_BYTES"),
        ...fromEnv("TX_IDLE_MS"),
      },
    });

    return {
      url: api.url,
      bucketName: bucket.bucketName,
      databaseId: registry.databaseId,
      graphClass: graph.className,
    };
  }),
);
