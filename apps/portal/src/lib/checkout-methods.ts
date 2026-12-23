import type { PortalPaymentDto, PortalPaymentOptionDto } from "@school-kit/types";

// Checkout 2.0 guardian method selection (issue #613).
//
// One rule for every authenticated guardian surface (whole invoice,
// instalment, arrears): the server's payment-options DTO is the only
// authority on which methods exist, and the guardian must explicitly pick
// one. A single available method is still shown for explicit selection —
// tapping "Pay" on an invoice is not consent to be redirected to Paystack,
// and it must not silently create a bank-transfer checkout either. When the
// options call has not answered (or failed), NO method is assumed: the old
// "legacy" fallback that auto-started Paystack on a 404 could send a parent
// to a provider the school never enabled.

export type MethodSelection =
  | { kind: "loading" }
  | { kind: "unavailable" } // options failed / invoice not in options: retry or contact school
  | { kind: "none" } // server answered: neither method available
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

/** A 409 from initiation means the balance/method moved under the payer: refresh, never retry blind. */
export function isStaleCheckoutStatus(status: number): boolean {
  return status === 409;
}

/**
 * Pending-attempt recovery (docs/checkout-v2-api.md, guardian review): a
 * 409 GUARDIAN_CHECKOUT_RECOVER carries the existing attempt's reference.
 * The client must verify that attempt before offering a new one — starting
 * another checkout could double-charge the guardian.
 */
export function guardianCheckoutRecovery(
  body: unknown,
): { reference: string; paymentId?: string } | undefined {
  if (body === null || typeof body !== "object" || !("error" in body)) return undefined;
  const error = (body as { error?: { code?: unknown; details?: unknown } }).error;
  if (error?.code !== "GUARDIAN_CHECKOUT_RECOVER") return undefined;
  const details = error.details;
  if (details === null || typeof details !== "object") return undefined;
  const { reference, paymentId } = details as { reference?: unknown; paymentId?: unknown };
  if (typeof reference !== "string" || reference.length === 0) return undefined;
  return { reference, paymentId: typeof paymentId === "string" ? paymentId : undefined };
}

/**
 * Only ever redirect to the provider checkout the API returned, and only if
 * it really is an HTTPS Paystack URL. Anything else is a provider failure to
 * surface, not a navigation to follow.
 */
export function paystackRedirectUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      ["paystack.com", "checkout.paystack.com"].includes(url.hostname) &&
      !url.username &&
      !url.password
    ) {
      return url.href;
    }
  } catch {
    /* not a URL */
  }
  return undefined;
}

export type PaymentOutcomeCopy = {
  heading: string;
  body: string;
  tone: "success" | "warning" | "danger";
  /** Receipt download only makes sense once money was actually applied. */
  receiptEligible: boolean;
};

/**
 * Received vs allocated are different facts (Checkout 2.0): funds can be
 * received with part — or none — applied to the invoice, the remainder held
 * for school reconciliation. Never call a zero-allocation payment "applied",
 * and never call PENDING a failure.
 */
export function paymentOutcomeCopy(
  payment: Pick<PortalPaymentDto, "status" | "allocatedKobo" | "unappliedKobo" | "receiptStatus"> &
    Partial<Pick<PortalPaymentDto, "purpose" | "creditGrantedKobo">>,
): PaymentOutcomeCopy {
  switch (payment.status) {
    case "SUCCESS": {
      if (payment.purpose === "WALLET") {
        return {
          heading: "Wallet top-up successful",
          body: "Your payment has been confirmed and added to the student's wallet. You can see the new balance on your child's page.",
          tone: "success",
          receiptEligible: false,
        };
      }
      const allocated = payment.allocatedKobo ?? 0;
      const unapplied = payment.unappliedKobo ?? 0;
      if (allocated === 0) {
        return {
          heading: "Funds received",
          body: "Your school received the funds and will review them. The invoice balance has not changed, so please do not pay again.",
          tone: "warning",
          receiptEligible: false,
        };
      }
      // Receipt download only once the server says ISSUED
      // (docs/checkout-v2-api.md): PENDING/FAILED means generation is
      // still queued or retrying, so offering the PDF would 409.
      const receiptEligible = payment.receiptStatus === "ISSUED";
      const receiptNote = receiptEligible
        ? ""
        : " Your receipt is still being prepared and will appear on the invoice shortly.";
      if (unapplied > 0) {
        return {
          heading: "Funds received",
          body: `Part of your payment was applied to the invoice. Your school will review the remaining funds — please do not pay the difference again.${receiptNote}`,
          tone: "warning",
          receiptEligible,
        };
      }
      return {
        heading: "Payment successful",
        body: `Your payment has been confirmed and applied to the invoice.${receiptNote}`,
        tone: "success",
        receiptEligible,
      };
    }
    case "PENDING":
      return {
        heading: "Still confirming your payment",
        body: "We have not had a final answer yet. If money left your account, please do not pay again — check the invoice in a few minutes.",
        tone: "warning",
        receiptEligible: false,
      };
    case "REVERSED":
      return {
        heading: "Payment reversed",
        body: payment.purpose === "WALLET"
          ? "This top-up was reversed, so it no longer counts in the wallet. Contact the school if you were expecting it to stand."
          : "This payment was reversed, so it no longer counts towards the invoice. Contact the school if you were expecting it to stand.",
        tone: "danger",
        receiptEligible: false,
      };
    default:
      return {
        heading: "Payment not completed",
        body: "This payment wasn't successful. No charge was applied — you can try again from your child's invoice.",
        tone: "danger",
        receiptEligible: false,
      };
  }
}
