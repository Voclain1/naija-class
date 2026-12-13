import { describe, expect, it } from "vitest";
import type { PortalPaymentOptionDto } from "@school-kit/types";
import { isStaleCheckoutStatus, resolveMethodSelection } from "./method-selection";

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
  it("offers exactly the server-enabled methods, single-method included", () => {
    expect(resolveMethodSelection({ option: option(true, true), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: true, bankTransfer: true });
    expect(resolveMethodSelection({ option: option(true, false), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: true, bankTransfer: false });
    expect(resolveMethodSelection({ option: option(false, true), loading: false, failed: false }))
      .toEqual({ kind: "methods", paystack: false, bankTransfer: true });
  });

  it("is contact-school when neither is available", () => {
    expect(resolveMethodSelection({ option: option(false, false), loading: false, failed: false }))
      .toEqual({ kind: "none" });
  });

  it("never assumes Paystack while loading or after a failure", () => {
    expect(resolveMethodSelection({ loading: true, failed: false }).kind).toBe("loading");
    expect(resolveMethodSelection({ loading: false, failed: true }).kind).toBe("unavailable");
    expect(resolveMethodSelection({ loading: false, failed: false }).kind).toBe("unavailable");
  });
});

describe("isStaleCheckoutStatus", () => {
  it("treats only 409 as stale-balance", () => {
    expect(isStaleCheckoutStatus(409)).toBe(true);
    expect(isStaleCheckoutStatus(500)).toBe(false);
    expect(isStaleCheckoutStatus(undefined)).toBe(false);
  });
});
