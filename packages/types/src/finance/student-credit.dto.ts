import { z } from "zod";

// Student wallet / credit balances (docs/modules/student-credit.md). Money
// is signed kobo in the ledger; request amounts are positive kobo except
// MANUAL_ADJUST, which is signed. The wallet is off by default; an owner or
// admin turns it on for their school, and the platform kill switch
// (`FEATURES_DISABLED`) still wins over the school's choice.

export const STUDENT_CREDIT_AUTO_APPLY_MODES = [
  "OFF",
  "ON_INVOICE_ISSUE",
  "OLDEST_ARREARS_FIRST",
] as const;
export type StudentCreditAutoApplyMode = (typeof STUDENT_CREDIT_AUTO_APPLY_MODES)[number];

/**
 * How parent payment screens present the wallet beside an invoice.
 * INVOICE_FIRST is the default: pay the invoice, any excess goes to the
 * wallet. WALLET_FIRST presents the wallet first; PARENT_CHOOSES presents
 * both without a default. The preference is stored in PR1 and consumed by
 * the parent wallet top-up flow; it never moves money by itself.
 */
export const STUDENT_WALLET_PAYMENT_PREFERENCES = [
  "INVOICE_FIRST",
  "WALLET_FIRST",
  "PARENT_CHOOSES",
] as const;
export type StudentWalletPaymentPreference =
  (typeof STUDENT_WALLET_PAYMENT_PREFERENCES)[number];

const reference = z.string().trim().min(1).max(200);
const reason = z.string().trim().min(1).max(500);
const amountKobo = z.number().int().positive().max(2_147_483_647);

export const grantStudentCreditSchema = z.object({
  paymentId: z.string().uuid(),
  amountKobo,
  reference,
  reason: reason.optional(),
}).strict();
export type GrantStudentCreditInput = z.infer<typeof grantStudentCreditSchema>;

export const applyStudentCreditSchema = z.object({
  invoiceId: z.string().uuid(),
  amountKobo: amountKobo.optional(),
  reference,
  reason: reason.optional(),
}).strict();
export type ApplyStudentCreditInput = z.infer<typeof applyStudentCreditSchema>;

export const reverseStudentCreditSchema = z.object({
  reference,
  reason: reason.optional(),
}).strict();
export type ReverseStudentCreditInput = z.infer<typeof reverseStudentCreditSchema>;

// Manual grant / adjust / refund-out need `student-credit.adjust`
// (owner/admin/bursar by default; an owner/admin can switch it off for
// the bursar role or one person in Settings → Finance visibility):
// they create, change or pay out credit without a payment behind it,
// so a reason is always required and recorded.
export const manualStudentCreditSchema = z.object({
  amountKobo,
  reference,
  reason,
}).strict();
export type ManualStudentCreditInput = z.infer<typeof manualStudentCreditSchema>;

export const adjustStudentCreditSchema = z.object({
  amountKobo: z.number().int().refine((v) => v !== 0, "amountKobo must not be zero")
    .refine((v) => Math.abs(v) <= 2_147_483_647, "amountKobo is too large"),
  reference,
  reason,
}).strict();
export type AdjustStudentCreditInput = z.infer<typeof adjustStudentCreditSchema>;

export const wrongAccountStudentCreditSchema = z.object({
  sourceStudentId: z.string().uuid(),
  targetStudentId: z.string().uuid(),
  amountKobo,
  reference,
  sourcePaymentId: z.string().uuid().optional(),
  reason,
  evidenceNote: z.string().trim().min(1).max(1000),
}).strict();
export type WrongAccountStudentCreditInput = z.infer<typeof wrongAccountStudentCreditSchema>;

export const studentCreditConfigSchema = z.object({
  /** School self-serve wallet toggle. Owner/admin only (controller). */
  enabled: z.boolean().optional(),
  /** Owner/admin only (controller). */
  paymentPreference: z.enum(STUDENT_WALLET_PAYMENT_PREFERENCES).optional(),
  /** Owner/admin/bursar adjust path, as before. */
  autoApply: z.enum(STUDENT_CREDIT_AUTO_APPLY_MODES).optional(),
}).strict().refine(
  (v) => v.enabled !== undefined || v.paymentPreference !== undefined || v.autoApply !== undefined,
  "Choose at least one student wallet setting to save.",
);
export type StudentCreditConfigInput = z.infer<typeof studentCreditConfigSchema>;

export interface StudentCreditEntryDto {
  id: string;
  studentId: string;
  kind: string;
  amountKobo: number; // signed
  sourcePaymentId: string | null;
  sourceInvoiceId: string | null;
  targetInvoiceId: string | null;
  reversesEntryId: string | null;
  reference: string;
  reason: string | null;
  createdBy: string | null;
  createdAt: Date;
}

export interface StudentCreditBalanceDto {
  studentId: string;
  /** Ledger sum in kobo. Readable even when the switch is off. */
  balanceKobo: number;
  /** Whether new grants/applies are currently allowed for this school. */
  enabled: boolean;
  autoApply: StudentCreditAutoApplyMode;
  /**
   * Whether THIS caller may run the adjust handlers (manual grant/adjust,
   * refund-out, reversal, wrong-account, config) right now: they hold
   * `student-credit.adjust` (owner/admin/bursar by default) or an explicit
   * `student_credit` finance grant, AND an admin has not switched it off
   * for their role/person in Settings → Finance visibility. Presentation
   * only — the controller re-checks on every adjust request.
   */
  canAdjust: boolean;
  entries: StudentCreditEntryDto[];
}

export interface StudentCreditMutationDto {
  entry: StudentCreditEntryDto;
  balanceKobo: number;
  replayed: boolean;
}

export interface ApplyStudentCreditResultDto extends StudentCreditMutationDto {
  appliedKobo: number;
  invoiceTotalPaid: number;
  invoiceStatus: string;
}

export interface WrongAccountStudentCreditResultDto {
  outEntry: StudentCreditEntryDto;
  inEntry: StudentCreditEntryDto;
  grantEntry: StudentCreditEntryDto | null;
  sourceBalanceKobo: number;
  targetBalanceKobo: number;
  replayed: boolean;
}

export interface StudentCreditConfigDto {
  /** Effective state: school toggle on AND platform not disabling it. */
  enabled: boolean;
  /** The school's own stored toggle, before the platform kill switch. */
  schoolEnabled: boolean;
  /** True while FEATURES_DISABLED forces the wallet off platform-wide. */
  platformDisabled: boolean;
  paymentPreference: StudentWalletPaymentPreference;
  autoApply: StudentCreditAutoApplyMode;
  /** Owner/admin only: may change enabled/paymentPreference. */
  canConfigureWallet: boolean;
  /** See StudentCreditBalanceDto.canAdjust. */
  canAdjust: boolean;
  /**
   * The school holds at least one credit ledger entry. With the switch off
   * the bursary UI stays reachable only while this is true, so existing
   * credit can still be read, reversed or refunded out — flag-off must
   * never strand a family's money.
   */
  hasCreditEntries: boolean;
}
