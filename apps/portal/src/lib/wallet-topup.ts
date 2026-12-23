import {
  WALLET_TOP_UP_MAX_KOBO,
  WALLET_TOP_UP_MIN_KOBO,
  type PortalStudentWalletDto,
  type StudentWalletPaymentPreference,
} from "@school-kit/types";

// Student wallet top-up, portal side (docs/modules/student-credit.md).
// Pure presentation/parsing only: whether the wallet is on and whether
// Paystack checkout is live are the server's facts (PortalStudentWalletDto);
// the balance is the API's figure, never computed here. The one arithmetic
// is parsing the parent's typed naira amount into integer kobo.

/** Typed naira ("5000", "5,000.50", "₦1,200") -> kobo, or null. No floats. */
export function walletAmountToKobo(input: string): number | null {
  const cleaned = input.replace(/[₦,\s]/g, "");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return null;
  const total = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(total)) return null;
  if (total < WALLET_TOP_UP_MIN_KOBO || total > WALLET_TOP_UP_MAX_KOBO) return null;
  return total;
}

export interface WalletCta {
  /** Show the wallet card at all (enabled, or money/history to account for). */
  visible: boolean;
  /** Show the add-money form. */
  canTopUp: boolean;
  /** Wallet CTA is the primary action on the fees section. */
  walletPrimary: boolean;
  /** Plain-language line explaining the school's preference, or null. */
  preferenceNote: string | null;
}

/**
 * How the wallet presents against paying an invoice directly, per the
 * school's payment preference. The preference only orders emphasis — both
 * routes stay available whenever the server allows them. Wallet off with
 * no balance/history: nothing renders (no empty state for a feature the
 * school has not switched on). Wallet off with money held: the card stays
 * so the family can see it, without a top-up form.
 */
export function walletCta(
  wallet: PortalStudentWalletDto | undefined,
  hasHistory: boolean,
): WalletCta {
  if (!wallet) return { visible: hasHistory, canTopUp: false, walletPrimary: false, preferenceNote: null };
  const visible = wallet.enabled || wallet.balanceKobo !== 0 || hasHistory;
  const preference: StudentWalletPaymentPreference = wallet.paymentPreference;
  return {
    visible,
    canTopUp: wallet.enabled && wallet.topUpAvailable,
    walletPrimary: wallet.enabled && preference === "WALLET_FIRST",
    preferenceNote:
      !wallet.enabled
        ? "Adding money to the wallet is switched off for this school right now. Money already in the wallet stays on your child's account — contact the bursary to apply or refund it."
        : preference === "WALLET_FIRST"
          ? "Your school asks parents to add money to the wallet first. You can still pay an invoice directly below."
          : preference === "INVOICE_FIRST"
            ? "Your school asks parents to pay invoices first. You can also add money to the wallet for future bills."
            : null,
  };
}
