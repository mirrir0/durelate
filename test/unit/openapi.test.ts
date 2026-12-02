import { describe, expect, it } from "bun:test";
import { openapi } from "../../src/openapi.ts";

describe("openapi", () => {
  it("is serialisable and describes every route the Worker serves", () => {
    const document = openapi("https://example.test");
    const json = JSON.parse(JSON.stringify(document)) as {
      openapi: string;
      servers: Array<{ url: string }>;
      paths: Record<string, unknown>;
    };
    expect(json.openapi).toBe("3.1.0");
    expect(json.servers[0]!.url).toBe("https://example.test");

    for (const path of [
      "/graphs",
      "/graphs/{id}",
      "/graphs/{id}/query",
      "/graphs/{id}/script",
      "/graphs/{id}/schema",
      "/graphs/{id}/audit",
      "/graphs/{id}/export",
      "/graphs/{id}/import",
      "/graphs/{id}/snapshots/{sid}",
      "/graphs/{id}/tokens",
      "/graphs/{id}/tokens/{tid}",
      "/db/{id}/query/v2",
      "/db/{id}/query/v2/tx",
      "/db/{id}/query/v2/tx/{tx}",
      "/db/{id}/query/v2/tx/{tx}/commit",
      "/tenants",
    ]) {
      expect(json.paths[path]).toBeDefined();
    }
  });

  it("documents the caps and the wire version", () => {
    const document = openapi("https://example.test") as unknown as {
      "x-durelate": { wire_version: string; limits: Record<string, string> };
    };
    expect(document["x-durelate"].wire_version).toBe("1");
    expect(Object.keys(document["x-durelate"].limits)).toContain("maxRows");
  });
});
