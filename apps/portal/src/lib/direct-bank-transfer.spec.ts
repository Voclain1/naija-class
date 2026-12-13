import { describe, expect, it } from "vitest";
import { BANK_TRANSFER_LIMITS, submitBankTransferClaimSchema } from "@school-kit/types";
import { transferAmountKobo, transferProofError } from "@school-kit/ui";

describe("direct bank transfer form validation", () => {
  it("converts partial and whole naira amounts exactly", () => {
    expect(transferAmountKobo("12500.50")).toBe("1250050");
    expect(transferAmountKobo(" 45000 ")).toBe("4500000");
    expect(transferAmountKobo("0.01")).toBe("1");
  });

  it.each(["", "0", "-12", "12.345", "12x", "1e4"])("rejects invalid amount %j", (amount) => {
    expect(transferAmountKobo(amount)).toBeNull();
  });

  it("uses only the v1 proof MIME types and size", () => {
    const { proofMaxBytes, proofMimeTypes } = BANK_TRANSFER_LIMITS;
    const check = (type: string, bytes: number) =>
      transferProofError(new File([new Uint8Array(bytes)], "proof", { type }), proofMaxBytes, proofMimeTypes);
    expect(check("application/pdf", proofMaxBytes)).toBeNull();
    expect(check("image/png", 1)).toBeNull();
    expect(check("image/jpeg", 1)).toBeNull();
    expect(check("image/jpeg", 0)).toMatch(/empty/);
    expect(check("image/png", proofMaxBytes + 1)).toMatch(/upload limit/);
    expect(check("text/html", 1)).toMatch(/supported/);
  });

  it("accepts only contract fields and rejects out-of-range kobo", () => {
    const claim = { amountKobo: "1250050", payerName: "Test Guardian", transferredAt: "2026-11-30T10:00:00Z" };
    expect(submitBankTransferClaimSchema.parse(claim).amountKobo).toBe(1250050);
    expect(submitBankTransferClaimSchema.safeParse({ ...claim, amountKobo: "100000000001" }).success).toBe(false);
    expect(submitBankTransferClaimSchema.safeParse({ ...claim, status: "APPROVED" }).success).toBe(false);
  });
});
