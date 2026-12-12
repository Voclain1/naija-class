import { describe, expect, it } from "vitest";

import { STAFF_PREVIEW_TTL_MS, digestOf, signPreview, verifyPreview } from "./staff-preview-token";

describe("staff preview token", () => {
  const d = digestOf({ op: "SUSPEND", target: "a" });

  it("verifies the digest it sealed", () => {
    const { token } = signPreview(d, 1_000);
    expect(verifyPreview(token, d, 2_000)).toBe("OK");
  });
  it("expires after ten minutes", () => {
    const { token, expiresAt } = signPreview(d, 1_000);
    expect(expiresAt.getTime()).toBe(1_000 + STAFF_PREVIEW_TTL_MS);
    expect(verifyPreview(token, d, 1_000 + STAFF_PREVIEW_TTL_MS - 1)).toBe("OK");
    expect(verifyPreview(token, d, 1_000 + STAFF_PREVIEW_TTL_MS)).toBe("EXPIRED");
  });
  it("refuses a different digest as MISMATCH", () => {
    const { token } = signPreview(d, 1_000);
    expect(verifyPreview(token, digestOf({ op: "SUSPEND", target: "b" }), 2_000)).toBe("MISMATCH");
  });
  it("refuses tampering, truncation and junk as INVALID", () => {
    const { token } = signPreview(d, 1_000);
    const [payload, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ d, e: 9_999_999_999_999 })).toString("base64url");
    expect(verifyPreview(`${forged}.${sig}`, d, 2_000)).toBe("INVALID");
    expect(verifyPreview(`${payload}.${sig.slice(1)}`, d, 2_000)).toBe("INVALID");
    expect(verifyPreview(payload, d, 2_000)).toBe("INVALID");
    expect(verifyPreview("", d, 2_000)).toBe("INVALID");
    expect(verifyPreview("....", d, 2_000)).toBe("INVALID");
  });
  it("digests ignore key order and undefined, but not content", () => {
    expect(digestOf({ a: 1, b: [1, 2] })).toBe(digestOf({ b: [1, 2], a: 1, c: undefined }));
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }));
    expect(digestOf({ a: [1, 2] })).not.toBe(digestOf({ a: [2, 1] }));
  });
});
