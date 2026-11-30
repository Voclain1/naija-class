import { z } from "zod";

import { bankAccountNumberSchema } from "../finance/bank-details.js";

// SchoolKit Direct Bank Transfer — API contract v1 (docs/direct-bank-transfer-api.md).
//
// A parent transfers to the school's OWN bank account, tells SchoolKit about it
// (a "claim"), and a school finance officer checks the bank credit and confirms
// the real amount. Only that confirmation posts money, through the same engine
// as every other payment. Money is integer KOBO everywhere (JSON numbers).
//
// Frontend rules this file encodes:
//  - Nothing here proves a payment. A PENDING claim never changes an invoice.
//  - Every amount shown to a parent is whatever the API returned; never compute.

export const BANK_TRANSFER_CONTRACT_VERSION = "1.0.0";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const bankTransferClaimStatusValues = ["PENDING", "APPROVED", "REJECTED"] as const;
export type BankTransferClaimStatus = (typeof bankTransferClaimStatusValues)[number];

export const bankTransferRejectReasonValues = [
  "NOT_RECEIVED", // no matching credit on the school's statement
  "AMOUNT_MISMATCH",
  "WRONG_ACCOUNT", // credit went somewhere else / not the school's account
  "DUPLICATE", // already confirmed or recorded
  "UNREADABLE_PROOF",
  "OTHER",
] as const;
export type BankTransferRejectReason = (typeof bankTransferRejectReasonValues)[number];

/** Why the feature is not usable for a school right now (also on parent availability). */
export const bankTransferUnavailableReasonValues = [
  "FEATURE_OFF", // platform switch `direct-bank-transfer` is off for the school
  "SCHOOL_NOT_OPTED_IN", // the school has not turned it on
  "BANK_DETAILS_INCOMPLETE", // bank name / account name / 10-digit number missing
] as const;
export type BankTransferUnavailableReason = (typeof bankTransferUnavailableReasonValues)[number];

/** Every error code this surface can return in `{ error: { code } }`. */
export const BANK_TRANSFER_ERROR_CODES = [
  "BANK_TRANSFER_UNAVAILABLE", // 409 — details.reason is a BankTransferUnavailableReason
  "BANK_TRANSFER_CHECKOUT_EXPIRED", // 410 — start a new checkout
  "BANK_TRANSFER_CLAIM_NOT_PENDING", // 409 — already decided (or approve with different figures than the first approval)
  "BANK_TRANSFER_CLAIM_ALREADY_PENDING", // 409 — one pending claim per checkout at a time
  "BANK_TRANSFER_NOT_RESUBMITTABLE", // 409 — not rejected / refused / already resubmitted / limit or window passed
  "BANK_TRANSFER_DUPLICATE_SUBMISSION", // 409 — Idempotency-Key reused with a different submission
  "BANK_TRANSFER_DESTINATION_CHANGED", // 409 — approval needs acknowledgeDestinationChange
  "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED", // 409 — details: { verifiedKobo, appliedKobo, unappliedKobo, invoiceStatus }
  "DUPLICATE_BANK_TRANSACTION", // 409 — this bank transaction id already posted
  "IDEMPOTENCY_KEY_REQUIRED", // 400 — claim POST without a valid Idempotency-Key header
  "INVALID_TRANSFER_DATE", // 400 — older than 90 days or in the future
  "INVALID_CREDIT_TIME", // 400 — bankCreditedAt in the future
  "INVALID_PROOF_FILE", // 400 — not PNG/JPEG/PDF by content, or empty
  "INVALID_UPLOAD", // 400 — malformed multipart
  "FILE_TOO_LARGE", // 413 — proof over 5 MiB
  "INVOICE_NOT_PAYABLE", // 409 — checkout on a cancelled/refunded invoice (existing code)
  "INVOICE_ALREADY_PAID", // 409 — checkout with nothing outstanding (existing code)
  "RECEIPT_NOT_AVAILABLE", // 409 — receipt retry on funds that are all unapplied (existing code)
  "REAUTHENTICATION_REQUIRED", // 403 — bank detail change without a valid currentPassword
  // Plain 404 (code NOT_FOUND) for any unknown id, other school's id, or id of a student/claim the guardian is not linked to.
] as const;
export type BankTransferErrorCode = (typeof BANK_TRANSFER_ERROR_CODES)[number];

// ---------------------------------------------------------------------------
// Limits (also enforced server-side; shown to the UI so it can pre-validate)
// ---------------------------------------------------------------------------

export const BANK_TRANSFER_LIMITS = {
  proofMaxBytes: 5 * 1024 * 1024,
  proofMimeTypes: ["image/png", "image/jpeg", "application/pdf"],
  checkoutValidityHours: 72,
  resubmissionWindowDays: 30,
  maxResubmissions: 3,
  payerNameMax: 120,
  noteMax: 300,
  transferredAtMaxAgeDays: 90,
  transferredAtMaxFutureMinutes: 10,
} as const;

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

const idSchema = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });
const bankTxnIdSchema = z
  .string()
  .trim()
  .min(4)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\-/ ]*$/, "Use letters, digits, spaces and . _ - / only");

/** What a parent is told to pay to. A snapshot: it never changes after the checkout is issued. */
export interface BankTransferDestinationDto {
  bankName: string;
  accountName: string;
  accountNumber: string;
}

// ---------------------------------------------------------------------------
// School settings (owner / admin)
//   GET /finance/bank-transfer/settings   PUT /finance/bank-transfer/settings
// ---------------------------------------------------------------------------

export interface BankTransferSettingsDto {
  /** The school's own opt-in. Default false. */
  enabled: boolean;
  /** Platform rollout switch `direct-bank-transfer` (off for every school by default). */
  platformFeatureEnabled: boolean;
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  /** All three destination fields present and valid. */
  destinationComplete: boolean;
  /** enabled && platformFeatureEnabled && destinationComplete — what parents see. */
  effective: boolean;
  unavailableReason: BankTransferUnavailableReason | null;
  pendingClaimCount: number;
}

export const updateBankTransferSettingsSchema = z
  .object({
    enabled: z.boolean().optional(),
    bankName: z.string().trim().min(2).max(100).optional(),
    accountName: z.string().trim().min(2).max(150).optional(),
    accountNumber: bankAccountNumberSchema.optional(),
    /**
     * Required whenever bankName / accountName / accountNumber would CHANGE an existing
     * value, or when enabling for the first time with new details: the signed-in user's
     * current password (re-authentication — a swapped account number redirects every
     * parent's money).
     */
    currentPassword: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== "currentPassword"), "Nothing to change");
export type UpdateBankTransferSettingsInput = z.infer<typeof updateBankTransferSettingsSchema>;

// ---------------------------------------------------------------------------
// Parent (guardian bearer auth) — all under /portal
// ---------------------------------------------------------------------------

export interface ParentBankTransferTargetDto {
  /** null = the whole invoice. */
  installmentId: string | null;
  label: string;
  /** What can still be paid against this target right now, kobo. */
  payableKobo: number;
}

export interface ParentBankTransferAvailabilityDto {
  available: boolean;
  unavailableReason: BankTransferUnavailableReason | null;
  invoiceId: string;
  targets: ParentBankTransferTargetDto[];
  /** The checkout this parent already has open for the invoice, if any. */
  openCheckout: ParentBankTransferCheckoutDto | null;
  claims: ParentBankTransferClaimDto[];
}

export interface ParentBankTransferCheckoutDto {
  id: string;
  invoiceId: string;
  installmentId: string | null;
  /** Amount payable against the target when the checkout was issued, kobo. Informational. */
  expectedKobo: number;
  destination: BankTransferDestinationDto;
  /** Put this in the transfer narration so the school can match it. */
  referenceCode: string;
  expiresAt: string;
  /** True once the school changed its bank details after this checkout was issued. */
  destinationChangedSinceIssued: boolean;
  /** True when the invoice's payable amount for this target is now different from expectedKobo. */
  amountChangedSinceIssued: boolean;
  currentPayableKobo: number;
}

export interface ParentBankTransferClaimDto {
  id: string;
  checkoutId: string;
  invoiceId: string;
  installmentId: string | null;
  status: BankTransferClaimStatus;
  claimedKobo: number;
  payerName: string;
  transferredAt: string;
  bankReference: string | null;
  hasProof: boolean;
  submittedAt: string;
  /** Set when status = APPROVED: what the school confirmed and applied. */
  confirmedKobo: number | null;
  appliedKobo: number | null;
  receiptAvailable: boolean;
  /** Set when status = REJECTED. */
  rejectReasonCode: BankTransferRejectReason | null;
  rejectNote: string | null;
  canResubmit: boolean;
  resubmissionOf: string | null;
  decidedAt: string | null;
}

/** POST /portal/students/:studentId/invoices/:invoiceId/bank-transfer/checkouts */
export const createBankTransferCheckoutSchema = z
  .object({ installmentId: idSchema.optional() })
  .strict();
export type CreateBankTransferCheckoutInput = z.infer<typeof createBankTransferCheckoutSchema>;

/**
 * Text fields of POST /portal/bank-transfer/checkouts/:checkoutId/claims
 * and POST /portal/bank-transfer/claims/:claimId/resubmit, sent as multipart/form-data
 * (strings; amountKobo is parsed to an integer). The optional file part is named `proof`.
 */
export const submitBankTransferClaimSchema = z
  .object({
    amountKobo: z.coerce.number().int().positive().max(100_000_000_000),
    payerName: z.string().trim().min(2).max(BANK_TRANSFER_LIMITS.payerNameMax),
    transferredAt: isoDateTime,
    bankReference: z
      .string()
      .trim()
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._\-/ ]*$/)
      .optional()
      .or(z.literal("").transform(() => undefined)),
  })
  .strict();
export type SubmitBankTransferClaimInput = z.infer<typeof submitBankTransferClaimSchema>;

// ---------------------------------------------------------------------------
// Staff (owner / admin / bursar) — /finance/bank-transfers
// ---------------------------------------------------------------------------

export interface StaffBankTransferClaimDto {
  id: string;
  status: BankTransferClaimStatus;
  invoiceId: string;
  installmentId: string | null;
  studentId: string;
  studentName: string;
  admissionNumber: string;
  guardianName: string;
  referenceCode: string;
  claimedKobo: number;
  payerName: string;
  transferredAt: string;
  bankReference: string | null;
  hasProof: boolean;
  proofMime: string | null;
  destination: BankTransferDestinationDto;
  /** The school's bank details differ from the snapshot the parent was shown. */
  destinationChanged: boolean;
  /** Current ledger position, for the reviewer. Never mutated by a pending claim. */
  invoiceStatus: string;
  invoiceBalanceKobo: number;
  targetBalanceKobo: number;
  /** Another claim (any status) or manual payment already uses the claimed/entered bank reference. */
  possibleDuplicate: boolean;
  submittedAt: string;
  resubmissionOf: string | null;
  decision: {
    decidedAt: string;
    decidedBy: string;
    verifiedKobo: number | null;
    appliedKobo: number | null;
    unappliedKobo: number | null;
    bankTransactionId: string | null;
    bankCreditedAt: string | null;
    paymentId: string | null;
    receiptNumber: string | null;
    receiptIssued: boolean;
    rejectReasonCode: BankTransferRejectReason | null;
    rejectNote: string | null;
  } | null;
}

export interface PaginatedStaffBankTransferClaimsDto {
  data: StaffBankTransferClaimDto[];
  total: number;
  page: number;
  limit: number;
}

export const listBankTransferClaimsSchema = z.object({
  status: z.enum(bankTransferClaimStatusValues).optional(),
  invoiceId: idSchema.optional(),
  studentId: idSchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});
export type ListBankTransferClaimsInput = z.infer<typeof listBankTransferClaimsSchema>;

/** POST /finance/bank-transfers/:id/approve */
export const approveBankTransferClaimSchema = z
  .object({
    /** What actually reached the school's account, from the bank statement. Not the parent's figure. */
    verifiedAmountKobo: z.number().int().positive().max(100_000_000_000),
    /** The bank's own transaction identifier / session id from the statement. Required. */
    bankTransactionId: bankTxnIdSchema,
    /** When the bank credited the account (statement time). */
    bankCreditedAt: isoDateTime,
    /** Required when the confirmed amount cannot all be applied (overpayment, changed balance, closed invoice). */
    confirmUnapplied: z.boolean().default(false),
    /** Required when the school's bank details changed after the parent was shown them. */
    acknowledgeDestinationChange: z.boolean().default(false),
    note: z.string().trim().max(BANK_TRANSFER_LIMITS.noteMax).optional(),
  })
  .strict();
export type ApproveBankTransferClaimInput = z.infer<typeof approveBankTransferClaimSchema>;

/** POST /finance/bank-transfers/:id/reject */
export const rejectBankTransferClaimSchema = z
  .object({
    reasonCode: z.enum(bankTransferRejectReasonValues),
    note: z.string().trim().max(BANK_TRANSFER_LIMITS.noteMax).optional(),
    /** Default true: the parent may submit again. */
    allowResubmission: z.boolean().default(true),
  })
  .strict();
export type RejectBankTransferClaimInput = z.infer<typeof rejectBankTransferClaimSchema>;

export interface ApproveBankTransferClaimResultDto {
  claim: StaffBankTransferClaimDto;
  paymentId: string;
  verifiedKobo: number;
  appliedKobo: number;
  unappliedKobo: number;
  invoiceStatus: string;
  /** false = the posting stands but the receipt failed; POST …/receipt/retry. */
  receiptIssued: boolean;
  receiptNumber: string | null;
  /** true when this call was a replay of an earlier identical approval. */
  replayed: boolean;
}

export interface BankTransferProofUrlDto {
  url: string;
  mime: string;
  expiresAt: string;
}
