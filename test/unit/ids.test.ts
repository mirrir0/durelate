import { describe, expect, it } from "bun:test";
import {
  isGraphId,
  isGraphName,
  newDataToken,
  newGraphId,
  newOwnerToken,
  newTenantKey,
  parseToken,
  sameHash,
  sha256Hex,
  tenantKeySecret,
  ulid,
} from "../../src/ids.ts";

describe("ulid", () => {
  it("is 26 Crockford characters and sorts by creation time", () => {
    const earlier = ulid(1_700_000_000_000);
    const later = ulid(1_700_000_000_001);
    expect(earlier).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(later > earlier).toBe(true);
  });

  it("produces distinct ids at the same millisecond", () => {
    const ids = new Set(Array.from({ length: 200 }, () => ulid(1_700_000_000_000)));
    expect(ids.size).toBe(200);
  });

  it("refuses a timestamp that is not 48 bits", () => {
    expect(() => ulid(-1)).toThrow();
    expect(() => ulid(2 ** 48)).toThrow();
  });
});

describe("graph ids and names", () => {
  it("keeps ids inside the OPFS store-name grammar", () => {
    for (let i = 0; i < 50; i++) {
      const id = newGraphId();
      expect(id).toMatch(/^g_[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(isGraphId(id)).toBe(true);
    }
  });

  it("separates the display name grammar from the id grammar", () => {
    expect(isGraphName("social")).toBe(true);
    expect(isGraphName("Social")).toBe(false);
    expect(isGraphName("s")).toBe(false);
    expect(isGraphId("Social")).toBe(true);
  });
});

describe("tokens", () => {
  it("parses an owner token and a data token", () => {
    const owner = newOwnerToken();
    expect(parseToken(owner)).toEqual({ kind: "owner", secret: owner.slice(3) });

    const data = newDataToken();
    expect(data.token).toBe(`dk_${data.id}_${data.secret}`);
    expect(parseToken(data.token)).toEqual({ kind: "data", id: data.id, secret: data.secret });
  });

  it("refuses malformed tokens rather than guessing", () => {
    for (const token of ["", "ok_", "dk_x", "dk_1234_zz", "bearer", "ok_" + "z".repeat(64)]) {
      expect(parseToken(token)).toBeUndefined();
    }
  });

  it("reads a tenant key's secret, and nothing else", () => {
    const key = newTenantKey();
    expect(tenantKeySecret(key)).toBe(key.slice(3));
    expect(tenantKeySecret("ok_" + "a".repeat(64))).toBeUndefined();
  });

  it("compares hashes in constant time", async () => {
    const a = await sha256Hex("one");
    const b = await sha256Hex("two");
    expect(sameHash(a, a)).toBe(true);
    expect(sameHash(a, b)).toBe(false);
    expect(sameHash(a, a.slice(1))).toBe(false);
  });
});
