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

/**
 * Pending-attempt recovery (docs/checkout-v2-api.md, guardian review): a
 * 409 GUARDIAN_CHECKOUT_RECOVER carries the existing attempt's reference.
 * Verify that attempt before offering a new one — a second checkout could
 * double-charge the guardian. Accepts the ApiError shape ({code, details})
 * or a raw error body.
 */
export function guardianCheckoutRecovery(
  error: unknown,
): { reference: string; paymentId?: string } | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const direct = error as { code?: unknown; details?: unknown };
  const nested = (error as { error?: { code?: unknown; details?: unknown } }).error;
  const code = direct.code ?? nested?.code;
  const details = direct.details ?? nested?.details;
  if (code !== "GUARDIAN_CHECKOUT_RECOVER") return undefined;
  if (details === null || typeof details !== "object") return undefined;
  const { reference, paymentId } = details as { reference?: unknown; paymentId?: unknown };
  if (typeof reference !== "string" || reference.length === 0) return undefined;
  return { reference, paymentId: typeof paymentId === "string" ? paymentId : undefined };
}
