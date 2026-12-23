// Student credit bursary UI helpers (docs/modules/student-credit.md §6).
// Pure presentation logic only: balances always come from the API, never
// computed here. The server re-checks the switch, permissions and the
// finance-visibility adjust gate on every request — these helpers only
// decide what to render.

import type { StudentCreditAutoApplyMode, StudentWalletPaymentPreference } from "@school-kit/types";

export const STUDENT_CREDIT_KIND_LABELS: Record<string, string> = {
  GRANT: "Overpayment held in wallet",
  APPLY: "Applied to an invoice",
  REVERSE_GRANT: "Credit grant reversed",
  REVERSE_APPLY: "Application reversed",
  REFUND_OUT: "Refunded to payer",
  WRONG_ACCOUNT_OUT: "Moved to another student (wrong account)",
  WRONG_ACCOUNT_IN: "Received from another student (wrong account)",
  MANUAL_GRANT: "Wallet money added by bursary",
  MANUAL_ADJUST: "Balance adjustment",
};

export function studentCreditKindLabel(kind: string): string {
  return STUDENT_CREDIT_KIND_LABELS[kind] ?? "Credit entry";
}

/**
 * Ledger label for one entry. A parent wallet top-up is a GRANT like an
 * overpayment grant, distinguished by its wallet-topup reference (and
 * reason) so the bursary can tell deliberate top-ups from excess held.
 */
export function studentCreditEntryLabel(entry: {
  kind: string;
  reference?: string | null;
  reason?: string | null;
}): string {
  if (entry.kind === "GRANT" && entry.reference?.startsWith("wallet-topup:")) {
    return "Parent wallet top-up";
  }
  return studentCreditKindLabel(entry.kind);
}

export const PAYMENT_PREFERENCE_LABELS: Record<StudentWalletPaymentPreference, string> = {
  INVOICE_FIRST: "Invoice first",
  WALLET_FIRST: "Wallet first",
  PARENT_CHOOSES: "Parent chooses",
};

export const PAYMENT_PREFERENCE_DESCRIPTIONS: Record<StudentWalletPaymentPreference, string> = {
  INVOICE_FIRST: "Parents pay the invoice first. Any extra money goes into the student's wallet.",
  WALLET_FIRST: "The wallet is presented first on parent payment screens, with invoice payment still available.",
  PARENT_CHOOSES: "Parents are shown both choices without one being presented as the default.",
};

export const AUTO_APPLY_LABELS: Record<StudentCreditAutoApplyMode, string> = {
  OFF: "Off — apply credit by hand",
  ON_INVOICE_ISSUE: "On issue — to the new invoice",
  OLDEST_ARREARS_FIRST: "On issue — oldest arrears first",
};

/**
 * Whether the Student wallet ledger section has anything to show. The nav
 * itself is always visible to owner/admin/bursar so the off state can
 * explain how to turn it on; this helper still distinguishes a live or
 * money-holding wallet from an empty, switched-off one.
 */
export function studentCreditReachable(config: {
  enabled: boolean;
  hasCreditEntries: boolean;
} | null | undefined): boolean {
  return Boolean(config && (config.enabled || config.hasCreditEntries));
}

export interface StudentCreditActions {
  /** Grant from unapplied / apply to invoice (payment.record, switch on). */
  canGrantOrApply: boolean;
  /** Manual grant / adjust / wrong-account (adjust, switch on). */
  canAdjustWhileOn: boolean;
  /** Refund-out / reversal (adjust, works with the switch off). */
  canRefundOrReverse: boolean;
  /** Auto-apply config (adjust; may be preset while the switch is off). */
  canConfigure: boolean;
}

export function studentCreditActions(args: {
  enabled: boolean;
  canRecord: boolean;
  canAdjust: boolean;
}): StudentCreditActions {
  return {
    canGrantOrApply: args.enabled && args.canRecord,
    canAdjustWhileOn: args.enabled && args.canAdjust,
    canRefundOrReverse: args.canAdjust,
    canConfigure: args.canAdjust,
  };
}

/**
 * Idempotency reference for one user-confirmed action. Generated once when
 * a form opens and reused on retry, so a double submit or a lost response
 * replays the original ledger entry instead of moving money twice.
 */
export function studentCreditReference(action: string): string {
  const uuid =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `ui-${action}:${uuid}`;
}

/** Signed kobo for display: "+₦5,000.00" / "−₦5,000.00" via formatKobo. */
export function signedKoboLabel(
  amountKobo: number,
  formatKobo: (kobo: number) => string,
): string {
  return amountKobo < 0
    ? `−${formatKobo(-amountKobo)}`
    : `+${formatKobo(amountKobo)}`;
}
