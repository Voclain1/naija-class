import { describe, expect, it } from "vitest";
import type { PortalPaymentOptionDto } from "@school-kit/types";
import {
  guardianCheckoutRecovery,
  isStaleCheckoutStatus,
  paymentOutcomeCopy,
  paystackRedirectUrl,
  resolveMethodSelection,
} from "./checkout-methods";

const option = (paystack: boolean, bankTransfer: boolean): PortalPaymentOptionDto =>
  ({
    invoiceId: "inv",
    targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 100 }],
    methods: {
      paystack: { available: paystack, unavailableReason: paystack ? null : "PAYSTACK_NOT_ENABLED" },
      bankTransfer: { available: bankTransfer, unavailableReason: bankTransfer ? null : "FEATURE_OFF" },
    },
  }) as PortalPaymentOptionDto;

describe("resolveMethodSelection", () => {
  it("offers both methods when the server enables both", () => {
    expect(resolveMethodSelection({ option: option(true, true), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: true, bankTransfer: true });
  });

  it("still requires explicit selection when only one method exists", () => {
    expect(resolveMethodSelection({ option: option(true, false), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: true, bankTransfer: false });
    expect(resolveMethodSelection({ option: option(false, true), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: false, bankTransfer: true });
  });

  it("is the contact-school state when neither is available", () => {
    expect(resolveMethodSelection({ option: option(false, false), loading: false, failed: false }))
      .toEqual({ kind: "none" });
  });

  it("never assumes a method while loading, on failure, or for a missing invoice", () => {
    expect(resolveMethodSelection({ loading: true, failed: false }).kind).toBe("loading");
    expect(resolveMethodSelection({ option: option(true, true), loading: false, failed: true }).kind)
      .toBe("unavailable");
    expect(resolveMethodSelection({ loading: false, failed: false }).kind).toBe("unavailable");
  });
});

describe("paystackRedirectUrl", () => {
  it("accepts only HTTPS Paystack checkout URLs", () => {
    expect(paystackRedirectUrl("https://checkout.paystack.com/abc")).toContain("checkout.paystack.com");
    expect(paystackRedirectUrl("http://checkout.paystack.com/abc")).toBeUndefined();
    expect(paystackRedirectUrl("https://evil.example/checkout.paystack.com")).toBeUndefined();
    expect(paystackRedirectUrl("https://user@checkout.paystack.com/abc")).toBeUndefined();
    expect(paystackRedirectUrl(undefined)).toBeUndefined();
    expect(paystackRedirectUrl("not a url")).toBeUndefined();
  });
});

describe("paymentOutcomeCopy", () => {
  it("distinguishes received, partly applied and fully applied", () => {
    expect(paymentOutcomeCopy({ status: "SUCCESS", allocatedKobo: 0, unappliedKobo: 500 }))
      .toMatchObject({ heading: "Funds received", receiptEligible: false });
    expect(paymentOutcomeCopy({ status: "SUCCESS", allocatedKobo: 300, unappliedKobo: 200 }).body)
      .toContain("Part of your payment was applied");
    expect(paymentOutcomeCopy({ status: "SUCCESS", allocatedKobo: 500, unappliedKobo: 0, receiptStatus: "ISSUED" }))
      .toMatchObject({ heading: "Payment successful", receiptEligible: true });
    // Receipt not yet issued: no download offered, copy says it is coming.
    const pendingReceipt = paymentOutcomeCopy({ status: "SUCCESS", allocatedKobo: 500, unappliedKobo: 0, receiptStatus: "PENDING" });
    expect(pendingReceipt.receiptEligible).toBe(false);
    expect(pendingReceipt.body).toContain("receipt is still being prepared");
  });

  it("never calls PENDING a failure and names REVERSED", () => {
    expect(paymentOutcomeCopy({ status: "PENDING" }).heading).toContain("Still confirming");
    expect(paymentOutcomeCopy({ status: "REVERSED" }).heading).toBe("Payment reversed");
    expect(paymentOutcomeCopy({ status: "FAILED" }).heading).toBe("Payment not completed");
    const wallet = paymentOutcomeCopy({
      status: "SUCCESS", purpose: "WALLET", allocatedKobo: 0, unappliedKobo: 0,
      creditGrantedKobo: 500, receiptStatus: "NOT_APPLICABLE",
    });
    expect(wallet.heading).toBe("Wallet top-up successful");
    expect(wallet.body).toMatch(/added to the student's wallet/);
    expect(wallet.receiptEligible).toBe(false);
  });
});

describe("isStaleCheckoutStatus", () => {
  it("treats 409 as refresh-the-balance", () => {
    expect(isStaleCheckoutStatus(409)).toBe(true);
    expect(isStaleCheckoutStatus(500)).toBe(false);
  });
});

describe("guardianCheckoutRecovery", () => {
  it("extracts the existing attempt from a GUARDIAN_CHECKOUT_RECOVER 409", () => {
    expect(guardianCheckoutRecovery({
      error: { code: "GUARDIAN_CHECKOUT_RECOVER", details: { reference: "PSK-1", paymentId: "pay_1" } },
    })).toEqual({ reference: "PSK-1", paymentId: "pay_1" });
  });

  it("ignores other errors and malformed bodies", () => {
    expect(guardianCheckoutRecovery({ error: { code: "INVOICE_ALREADY_PAID" } })).toBeUndefined();
    expect(guardianCheckoutRecovery({ error: { code: "GUARDIAN_CHECKOUT_RECOVER", details: {} } })).toBeUndefined();
    expect(guardianCheckoutRecovery(null)).toBeUndefined();
    expect(guardianCheckoutRecovery("nope")).toBeUndefined();
  });
});
