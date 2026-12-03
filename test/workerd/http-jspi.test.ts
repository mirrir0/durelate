/**
 * HTTP from inside DuckDB, in a Worker.
 *
 * DuckDB's HTTPUtil is synchronous and a Worker has nothing to block on, so
 * DuckDB-Wasm used to reach the network with synchronous XMLHttpRequest — which
 * does not exist here. The transport now suspends the wasm stack on `fetch`
 * through JSPI, and only the async entry point may do it.
 *
 * Quack's client is the consumer: it is the only code in this build that goes
 * through HTTPUtil, and its failure messages tell the two paths apart.
 */

import { describe, expect, it } from "vitest";
import { DuckDB } from "../../src/duckdb-wasm/bindings.ts";

// Answers HTTP but not the quack protocol, so a response arriving is the proof.
const HOST = "quack:example.com:443";

const attach = async (run: () => Promise<unknown> | unknown): Promise<string> => {
  try {
    await run();
    return "no error";
  } catch (e) {
    return String(e);
  }
};

describe("HTTP through JSPI", () => {
  it("sends a real request and reads the real response", { timeout: 120_000 }, async () => {
    const db = await DuckDB.create();
    db.open(":memory:");
    db.query("CREATE SECRET (TYPE quack, TOKEN 'super_secret')");
    const error = await attach(() => db.queryAsync(`ATTACH '${HOST}' AS remote`));
    db.close();
    // A status from the server, not a transport failure: the request was made.
    expect(error).toContain("Method Not Allowed");
  });

  it("refuses on the synchronous entry point without trapping", { timeout: 60_000 }, async () => {
    const db = await DuckDB.create();
    db.open(":memory:");
    db.query("CREATE SECRET (TYPE quack, TOKEN 'super_secret')");
    const error = await attach(() => db.query(`ATTACH '${HOST}' AS remote`));
    db.close();
    expect(error).toContain("cannot reach the network");
    expect(error).not.toContain("SuspendError");
  });
});
