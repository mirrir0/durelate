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

/** Caps, shared by every Worker: the object reads them, not the control plane. */
const caps = {
  ...fromEnv("MAX_ROWS"),
  ...fromEnv("MAX_ENVELOPE_BYTES"),
  ...fromEnv("MAX_BODY_BYTES"),
  ...fromEnv("MAX_EXECUTION_MS"),
  ...fromEnv("MAX_IMPORT_BYTES"),
  ...fromEnv("TX_IDLE_MS"),
};

/**
 * One Worker per engine family.
 *
 * The wasm is the reason: Relate's bundle, PGlite's 40 MB cluster image and
 * DuckDB's 41 MB module cannot share a script without one engine paying for
 * another's cold start, and DuckDB would not fit at all. Each of these hosts a
 * `Graph` Durable Object and registers exactly one engine; the control plane
 * binds to each `Graph` class across scripts.
 */
const engineWorker = (
  name: string,
  main: string,
  rules: Array<{ type: "CompiledWasm" | "Data" | "Text"; globs: string[] }>,
  peers: Record<string, unknown> = {},
) =>
  Cloudflare.Worker(name, {
    main,
    compatibility: { date: "2026-11-02" },
    rules,
    env: {
      GRAPH: Cloudflare.DurableObject("Graph"),
      // Peers this engine may reach across scripts. An object is given the
      // namespaces bound to the Worker that hosts it and nothing else, so a
      // database that federates has to be told which script hosts each engine.
      ...peers,
      ...caps,
    },
  });

export default Alchemy.Stack(
  "Durelate",
  {
    providers: Cloudflare.providers(),
    // A state store of our own rather than the account's shared
    // `alchemy-state-store`: the stack's deployment state should not be hostage
    // to another stack's store, and this one is bootstrapped on first deploy.
    state:
      process.env.DURELATE_STATE === "local"
        ? Alchemy.localState()
        : Cloudflare.state({ workerName: "durelate-state-store" }),
  },
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.Bucket("Bucket");
    const registry = yield* Cloudflare.D1.Database("Registry");

    // Globs are relative to the entry's directory, and the assets live one
    // level up (`src/relate-wasm`, `src/pglite-wasm`), hence the `../` forms.
    const relate = yield* engineWorker("Relate", "./src/workers/relate.ts", [
      { type: "CompiledWasm", globs: [`${process.cwd()}/src/**/*.wasm`] },
    ]);

    const pglite = yield* engineWorker("Pglite", "./src/workers/pglite.ts", [
      { type: "CompiledWasm", globs: [`${process.cwd()}/src/**/*.wasm`] },
      { type: "Data", globs: [`${process.cwd()}/src/**/*.data`] },
    ]);

    const sqlite = yield* engineWorker("Sqlite", "./src/workers/sqlite.ts", []);

    // DuckDB ships its module plus the blank database it starts from, and it is
    // the one engine that joins across live peers — so it is also the one that
    // needs the other engines' namespaces.
    const duckdb = yield* engineWorker(
      "Duckdb",
      "./src/workers/duckdb.ts",
      [
        { type: "CompiledWasm", globs: [`${process.cwd()}/src/**/*.wasm`] },
        { type: "Data", globs: [`${process.cwd()}/src/**/*.data`] },
      ],
      // `Cloudflare.DurableObject`, not a literal: a plain object in `env` is
      // emitted as a JSON binding, and the object then finds `{className,
      // scriptName}` where it expected a namespace — `idFromName` missing, on
      // the deployed Worker only.
      {
        GRAPH_RELATE: Cloudflare.DurableObject("GraphRelate", {
          className: "Graph",
          scriptName: relate.workerName,
        }),
        GRAPH_PGLITE: Cloudflare.DurableObject("GraphPglite", {
          className: "Graph",
          scriptName: pglite.workerName,
        }),
        GRAPH_SQLITE: Cloudflare.DurableObject("GraphSqlite", {
          className: "Graph",
          scriptName: sqlite.workerName,
        }),
      },
    );

    const api = yield* Cloudflare.Worker("Api", {
      main: "./src/worker.ts",
      compatibility: { date: "2026-11-02" },
      env: {
        DB: registry,
        SNAPSHOTS: bucket,
        // The operator surface: `POST /tenants`, `GET /graphs`, prune. Unset
        // disables it — which also means no tenant can be created.
        ...fromEnv("ADMIN_TOKEN"),
        // Routing: one namespace per engine family, each hosted elsewhere.
        GRAPH_RELATE: Cloudflare.DurableObject("GraphRelate", {
          className: "Graph",
          scriptName: relate.workerName,
        }),
        GRAPH_PGLITE: Cloudflare.DurableObject("GraphPglite", {
          className: "Graph",
          scriptName: pglite.workerName,
        }),
        GRAPH_SQLITE: Cloudflare.DurableObject("GraphSqlite", {
          className: "Graph",
          scriptName: sqlite.workerName,
        }),
        GRAPH_DUCKDB: Cloudflare.DurableObject("GraphDuckdb", {
          className: "Graph",
          scriptName: duckdb.workerName,
        }),
      },
    });

    return {
      url: api.url,
      bucketName: bucket.bucketName,
      databaseId: registry.databaseId,
      engines: {
        relate: relate.workerName,
        pglite: pglite.workerName,
        sqlite: sqlite.workerName,
        duckdb: duckdb.workerName,
      },
    };
  }),
);
