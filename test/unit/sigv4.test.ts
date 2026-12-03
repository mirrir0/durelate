/**
 * The signer against AWS's own published example.
 *
 * From "Signature Calculation Examples: GET Object" in the S3 SigV4 docs: a
 * ranged GET of `examplebucket/test.txt` in us-east-1 at 2013-05-24T00:00:00Z
 * with the well-known example credentials. If the signature matches, the
 * canonical request, the string to sign and the key chain are all right — and
 * nothing else in this file needs a live bucket to be trustworthy.
 */

import { describe, expect, it } from "vitest";
import { signS3Request, s3Url, amzDate } from "../../src/duckdb-wasm/sigv4.ts";

const credentials = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
};

describe("sigv4", () => {
  it("reproduces AWS's GET Object example signature", async () => {
    const signed = await signS3Request({
      method: "GET",
      url: "https://examplebucket.s3.amazonaws.com/test.txt",
      credentials,
      region: "us-east-1",
      headers: { range: "bytes=0-9" },
      payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      now: new Date("2013-05-24T00:00:00Z"),
    });

    expect(signed.headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  it("sends the session token when the credentials are temporary", async () => {
    const signed = await signS3Request({
      method: "GET",
      url: "https://bucket.s3.us-east-1.amazonaws.com/key",
      credentials: { ...credentials, sessionToken: "token-123" },
      region: "us-east-1",
    });
    expect(signed.headers["x-amz-security-token"]).toBe("token-123");
    expect(signed.headers.authorization).toContain("x-amz-security-token");
  });

  it("signs a range request differently from a whole-object one", async () => {
    const base = {
      method: "GET" as const,
      url: "https://bucket.s3.us-east-1.amazonaws.com/key",
      credentials,
      region: "us-east-1",
      now: new Date("2024-01-01T00:00:00Z"),
    };
    const whole = await signS3Request(base);
    const ranged = await signS3Request({ ...base, headers: { range: "bytes=1024-2047" } });
    expect(ranged.headers.authorization).not.toBe(whole.headers.authorization);
    expect(ranged.headers.authorization).toContain("range");
  });

  it("builds virtual-hosted URLs for AWS and path-style for a custom endpoint", () => {
    expect(s3Url("bkt", "dir/file.parquet", "eu-west-1")).toBe(
      "https://bkt.s3.eu-west-1.amazonaws.com/dir/file.parquet",
    );
    expect(s3Url("bkt", "dir/file.parquet", "auto", "https://acct.r2.cloudflarestorage.com")).toBe(
      "https://acct.r2.cloudflarestorage.com/bkt/dir/file.parquet",
    );
  });

  it("formats the timestamp the way SigV4 wants it", () => {
    expect(amzDate(new Date("2013-05-24T00:00:00Z"))).toEqual({
      timestamp: "20130524T000000Z",
      date: "20130524",
    });
  });
});
