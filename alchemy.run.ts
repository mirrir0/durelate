import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/**
 * durelate — arbitrary numbers of durable Relate graphs on Cloudflare.
 *
 *   R2 Bucket      snapshot mirror (bulk bytes)
 *   D1 Database    graph index + snapshot archive (metadata + chunks)
 *   DurableObject  one object per graph; owns the engine and the claim
 *   Worker         the control plane: routing, minting, snapshots
 */
export default Alchemy.Stack(
  "Durelate",
  {
    providers: Cloudflare.providers(),
    // Local file state: the prototype does not need a remote state store, and
    // the R2-backed one needs credentials the deploy token may not carry.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.Bucket("Bucket");
    const registry = yield* Cloudflare.D1.Database("Registry");
    const graph = Cloudflare.DurableObject("Graph");

    const api = yield* Cloudflare.Worker("Api", {
      main: "./src/worker.ts",
      compatibility: { date: "2026-11-02" },
      env: {
        DB: registry,
        SNAPSHOTS: bucket,
        GRAPH: graph,
        // Optional: enables `GET /graphs` (the index of every graph name).
        ...(process.env.DURELATE_ADMIN_TOKEN
          ? { ADMIN_TOKEN: process.env.DURELATE_ADMIN_TOKEN }
          : {}),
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
