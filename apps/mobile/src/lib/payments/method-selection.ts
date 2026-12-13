import type { PortalPaymentOptionDto } from "@school-kit/types";

// Checkout 2.0 guardian method selection, mobile edition (issue #613) —
// mirrors apps/portal/src/lib/checkout-methods.ts so a parent sees the same
// rules in the app and the browser:
//
//  - the server's payment-options DTO is the only authority on methods;
//  - the guardian explicitly picks a method, even when only one exists
//    (tapping "Pay" never auto-redirects to Paystack and never silently
//    creates a bank-transfer checkout);
//  - while options load or after they fail, no method is assumed. The old
//    "legacy" fallback that auto-started Paystack on a 404 is gone: it
//    could send a parent to a provider the school never enabled.

export type MethodSelection =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "none" }
  | { kind: "methods"; paystack: boolean; bankTransfer: boolean };

export function resolveMethodSelection(input: {
  option?: PortalPaymentOptionDto;
  loading: boolean;
  failed: boolean;
}): MethodSelection {
  if (input.loading) return { kind: "loading" };
  if (input.failed || !input.option) return { kind: "unavailable" };
  const paystack = input.option.methods.paystack.available;
  const bankTransfer = input.option.methods.bankTransfer.available;
  if (!paystack && !bankTransfer) return { kind: "none" };
  return { kind: "methods", paystack, bankTransfer };
}

/** A 409 from initiation means the balance/method moved: refresh, never retry blind. */
export function isStaleCheckoutStatus(status: number | undefined): boolean {
  return status === 409;
}
