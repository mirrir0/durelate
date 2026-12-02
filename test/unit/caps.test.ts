import { describe, expect, it } from "bun:test";
import {
  DEFAULT_CAPS,
  bodyViolation,
  capsFromEnv,
  effectiveCaps,
  envelopeBytesViolation,
  envelopeViolation,
  requestedExecutionMs,
} from "../../src/caps.ts";

describe("capsFromEnv", () => {
  it("falls back to the defaults and ignores nonsense", () => {
    expect(capsFromEnv({})).toEqual(DEFAULT_CAPS);
    expect(capsFromEnv({ MAX_ROWS: "nope", MAX_EXECUTION_MS: "-5" })).toEqual(DEFAULT_CAPS);
    expect(capsFromEnv({ MAX_ROWS: "250" }).maxRows).toBe(250);
  });
});

describe("effectiveCaps", () => {
  it("clamps a request to the token and the operator", () => {
    const operator = { ...DEFAULT_CAPS, maxExecutionMs: 30_000, maxRows: 100 };
    expect(effectiveCaps(operator, undefined, 5_000).maxExecutionMs).toBe(5_000);
    expect(effectiveCaps(operator, { maxExecutionMs: 1_000 }, 5_000).maxExecutionMs).toBe(1_000);
    expect(effectiveCaps(operator, { maxExecutionMs: 60_000 }, 90_000).maxExecutionMs).toBe(30_000);
    expect(effectiveCaps(operator, undefined, undefined).maxExecutionMs).toBe(30_000);
  });

  it("never lets a token widen the row budget", () => {
    const operator = { ...DEFAULT_CAPS, maxRows: 100 };
    expect(effectiveCaps(operator, { maxRows: 10 }, undefined).maxRows).toBe(10);
    expect(effectiveCaps(operator, { maxRows: 10_000 }, undefined).maxRows).toBe(100);
  });

  it("always leaves at least a millisecond", () => {
    expect(effectiveCaps(DEFAULT_CAPS, undefined, 0).maxExecutionMs).toBe(DEFAULT_CAPS.maxExecutionMs);
    expect(effectiveCaps(DEFAULT_CAPS, { maxExecutionMs: 1 }, 0).maxExecutionMs).toBe(1);
  });
});

describe("violations", () => {
  it("refuses a row count over the budget, with a durelate code", () => {
    const violation = envelopeViolation({ rows: new Array(11), bytes: 0 }, { maxRows: 10, maxExecutionMs: 1 });
    expect(violation?.code).toBe("Neo.ClientError.Statement.ResultLimitExceeded");
    expect(violation?.message).toContain("limit of 10");
    expect(
      envelopeViolation({ rows: new Array(10), bytes: 0 }, { maxRows: 10, maxExecutionMs: 1 }),
    ).toBeUndefined();
  });

  it("refuses bytes over the envelope budget", () => {
    expect(envelopeBytesViolation(100, 99)?.code).toBe(
      "Neo.ClientError.Statement.ResultLimitExceeded",
    );
    expect(envelopeBytesViolation(99, 99)).toBeUndefined();
  });

  it("refuses a body over the body budget", () => {
    expect(bodyViolation(11, { ...DEFAULT_CAPS, maxBodyBytes: 10 })?.code).toBe(
      "Neo.ClientError.Request.EntityTooLarge",
    );
    expect(bodyViolation(10, { ...DEFAULT_CAPS, maxBodyBytes: 10 })).toBeUndefined();
  });
});

describe("requestedExecutionMs", () => {
  it("reads milliseconds from either spelling", () => {
    expect(requestedExecutionMs({ maxExecutionTime: 250 })).toBe(250);
    expect(requestedExecutionMs({ maxExecutionTimeMs: 250 })).toBe(250);
  });

  it("ignores a non-positive or non-numeric ask", () => {
    for (const body of [{}, { maxExecutionTime: 0 }, { maxExecutionTime: -1 }, { maxExecutionTime: "5" }]) {
      expect(requestedExecutionMs(body)).toBeUndefined();
    }
  });
});
