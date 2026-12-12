import { describe, expect, it } from "vitest";

import { pathFor } from "../../common/storage/storage.utils.js";
import {
  completeDestination,
  destinationFingerprint,
  newReferenceCode,
  normalizeBankTransactionId,
  submissionHash,
} from "./bank-transfer-destination.js";

describe("bank transfer helpers (pure)", () => {
  it("normalises bank transaction ids: no spaces, any case", () => {
    expect(normalizeBankTransactionId(" nip 2026 \t11 ab\n")).toBe("NIP202611AB");
    expect(normalizeBankTransactionId("First-Bank/99")).toBe("FIRST-BANK/99");
  });

  it("a destination is complete only with name, account name and a valid 10-digit number", () => {
    const ok = { bankName: " GTBank ", bankAccountName: "School Ltd", bankAccountNumber: "0123456789" };
    expect(completeDestination(ok)).toEqual({ bankName: "GTBank", accountName: "School Ltd", accountNumber: "0123456789" });
    for (const bad of [
      { ...ok, bankName: null },
      { ...ok, bankName: "  " },
      { ...ok, bankAccountName: null },
      { ...ok, bankAccountNumber: "123456789" },
      { ...ok, bankAccountNumber: "01234567890" },
      { ...ok, bankAccountNumber: "012345678a" },
    ]) expect(completeDestination(bad)).toBeNull();
  });

  it("the fingerprint changes with any part of the destination and ignores letter case of names", () => {
    const a = { bankName: "GTBank", accountName: "School Ltd", accountNumber: "0123456789" };
    expect(destinationFingerprint(a)).toBe(destinationFingerprint({ ...a, bankName: "gtbank", accountName: "SCHOOL LTD" }));
    expect(destinationFingerprint(a)).not.toBe(destinationFingerprint({ ...a, accountNumber: "0123456780" }));
    expect(destinationFingerprint(a)).not.toBe(destinationFingerprint({ ...a, bankName: "Zenith" }));
  });

  it("reference codes are readable and effectively unique", () => {
    const seen = new Set(Array.from({ length: 500 }, () => newReferenceCode()));
    expect(seen.size).toBe(500);
    for (const code of seen) expect(code).toMatch(/^SK-[A-HJKMNP-Z2-9]{8}$/);
  });

  it("the submission hash separates different content and ignores timestamp formatting", () => {
    const base = { checkoutId: "c", amountKobo: 100, payerName: "A B", transferredAt: "2026-11-30T10:00:00.000Z", bankReference: null, proofSha256: null, resubmissionOf: null };
    expect(submissionHash(base)).toBe(submissionHash({ ...base, transferredAt: "2026-11-30T11:00:00+01:00" }));
    for (const change of [{ amountKobo: 101 }, { payerName: "A C" }, { proofSha256: "x" }, { resubmissionOf: "p" }, { checkoutId: "d" }]) {
      expect(submissionHash({ ...base, ...change })).not.toBe(submissionHash(base));
    }
  });

  it("proof storage keys live under the school's private prefix and refuse traversal and other extensions", () => {
    const school = "11111111-1111-4111-8111-111111111111";
    const claim = "22222222-2222-4222-8222-222222222222";
    expect(pathFor(school, { kind: "bank-transfer-proof", claimId: claim, ext: "pdf" })).toBe(`schools/${school}/bank-transfer-proofs/${claim}.pdf`);
    expect(() => pathFor(school, { kind: "bank-transfer-proof", claimId: "../x", ext: "png" })).toThrow();
    expect(() => pathFor(school, { kind: "bank-transfer-proof", claimId: claim, ext: "html" as never })).toThrow();
    expect(() => pathFor(school, { kind: "bank-transfer-proof", claimId: claim, ext: "webp" as never })).toThrow();
  });
});
