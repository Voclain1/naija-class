import { z } from "zod";

import type { ReceiptStatus } from "../finance/payment.dto.js";

import type { BankTransferUnavailableReason, StaffBankTransferClaimDto } from "./index.js";

const NOTE_MAX = 300;

// Direct Bank Transfer — API contract v1.2.0 (docs/direct-bank-transfer-api.md §14–§18).
// Issue #581. Additive to v1.1.x except the two behaviour changes called out in §14:
//   - `bankTransactionId` on approve is now OPTIONAL;
//   - a typed identifier that is too generic to prove uniqueness no longer blocks (it is evidence).

export const BANK_TRANSFER_CONTRACT_VERSION_V12 = "1.2.0";

const idSchema = z.string().uuid();
const isoDateTime = z.string().datetime({ offset: true });

// ---------------------------------------------------------------------------
// 1. Approval evidence and duplicate review
// ---------------------------------------------------------------------------

/**
 * What identifies the credit.
 *  BANK_REFERENCE — a specific identifier (bank session id / NIP reference, ≥ 8 characters with ≥ 4 digits):
 *                   unique per school across claims and manual transfers; a repeat is a HARD conflict.
 *  WEAK_REFERENCE — typed, but too generic to prove anything ("TRANSFER", "school fees"): kept as a note,
 *                   NOT unique; the credit is judged on evidence like NONE.
 *  NONE           — no bank identifier. Never proven unique by the claim's own id.
 */
export const bankTransferIdentifierKindValues = ["BANK_REFERENCE", "WEAK_REFERENCE", "NONE"] as const;
export type BankTransferIdentifierKind = (typeof bankTransferIdentifierKindValues)[number];

export const bankTransferIdentifierSourceValues = ["STATEMENT", "PARENT_REFERENCE"] as const;
export type BankTransferIdentifierSource = (typeof bankTransferIdentifierSourceValues)[number];

const bankTxnIdV12 = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\-/ ]*$/, "Use letters, digits, spaces and . _ - / only");

/**
 * POST /finance/bank-transfers/:id/approve (v1.2). Replaces the v1.1 body; every v1.1 body is still valid.
 *
 * Evidence rules (server-enforced):
 *  - `bankTransactionId` given            → source STATEMENT (the officer read it off the statement).
 *  - `useParentReference: true`           → the parent's own reference becomes the identifier, source
 *                                           PARENT_REFERENCE; requires `statementVerified: true`.
 *  - neither                              → kind NONE; requires `statementVerified: true`.
 *  - kind WEAK_REFERENCE or NONE          → if the duplicate review finds candidates, requires `confirmNoDuplicate: true`.
 */
export const approveBankTransferClaimV12Schema = z
  .object({
    verifiedAmountKobo: z.number().int().positive().max(100_000_000_000),
    bankCreditedAt: isoDateTime,
    bankTransactionId: bankTxnIdV12.optional(),
    useParentReference: z.boolean().default(false),
    /** "I opened the school's bank statement and found this credit." Required without a statement identifier. */
    statementVerified: z.boolean().default(false),
    /** "I reviewed the possible duplicates; this is a separate credit." */
    confirmNoDuplicate: z.boolean().default(false),
    confirmUnapplied: z.boolean().default(false),
    acknowledgeDestinationChange: z.boolean().default(false),
    note: z.string().trim().max(NOTE_MAX).optional(),
    /**
     * PR #605 phase 2 (C6): the live replacement invoice to post this verified
     * credit to, when the claim's own invoice is CANCELLED. Only for the
     * cancelled-source case — a live source invoice with a different target is
     * refused (BANK_TRANSFER_TARGET_MISMATCH). When a target is demanded and it
     * cannot take the money, approval fails (BANK_TRANSFER_TARGET_NOT_PAYABLE)
     * instead of silently holding the funds unapplied.
     */
    applyToInvoiceId: idSchema.optional(),
  })
  .strict()
  .refine((v) => !(v.bankTransactionId && v.useParentReference), {
    message: "Give a bank transaction id or use the parent's reference, not both",
  });
export type ApproveBankTransferClaimV12Input = z.infer<typeof approveBankTransferClaimV12Schema>;

/** An existing record that may be the same credit. Tenant-scoped; staff of this school only. */
export interface BankTransferDuplicateRecordDto {
  kind: "CLAIM" | "PAYMENT";
  claimId: string | null;
  paymentId: string | null;
  /** Null only if the matching payment is a wallet top-up (no invoice). */
  invoiceId: string | null;
  studentName: string;
  admissionNumber: string;
  amountKobo: number;
  /** Bank credit time for a claim, payment time for a manual payment. */
  creditedAt: string | null;
  method: string;
  receiptNumber: string | null;
  /** Why it was flagged. */
  matchedOn: ("IDENTIFIER" | "AMOUNT_AND_TIME" | "PAYER_AND_AMOUNT")[];
}

/** 409 details for DUPLICATE_BANK_TRANSACTION: the existing record the identifier already posted. */
export interface BankTransferDuplicateConflictDto {
  existing: BankTransferDuplicateRecordDto;
}

/** 409 details for BANK_TRANSFER_DUPLICATE_REVIEW_REQUIRED: resend with confirmNoDuplicate=true after checking. */
export interface BankTransferDuplicateReviewDto {
  candidates: BankTransferDuplicateRecordDto[];
}

/** POST /finance/bank-transfers/:id/duplicate-review — read-only preview before approving. */
export const bankTransferDuplicateReviewSchema = z
  .object({
    verifiedAmountKobo: z.number().int().positive().max(100_000_000_000),
    bankCreditedAt: isoDateTime,
    bankTransactionId: bankTxnIdV12.optional(),
    useParentReference: z.boolean().default(false),
  })
  .strict();
export type BankTransferDuplicateReviewInput = z.infer<typeof bankTransferDuplicateReviewSchema>;

export interface BankTransferDuplicateReviewResultDto {
  identifierKind: BankTransferIdentifierKind;
  identifierSource: BankTransferIdentifierSource | null;
  /** Set when approving would be refused outright. */
  hardConflict: BankTransferDuplicateRecordDto | null;
  /** Set when approving needs confirmNoDuplicate. Empty for BANK_REFERENCE. */
  candidates: BankTransferDuplicateRecordDto[];
  requiresStatementVerification: boolean;
  requiresConfirmNoDuplicate: boolean;
}

/** What the staff DTO's `decision` now also carries. */
export interface BankTransferDecisionEvidenceDto {
  identifierKind: BankTransferIdentifierKind;
  identifierSource: BankTransferIdentifierSource | null;
  statementVerified: boolean;
  duplicateCandidatesReviewed: number;
  duplicateReviewConfirmed: boolean;
}

// ---------------------------------------------------------------------------
// 2. Receipts: status on every payment surface
// ---------------------------------------------------------------------------

export interface PaymentReceiptStateDto {
  receiptStatus: ReceiptStatus;
  receiptNumber: string | null;
  receiptAttempts: number;
  /** Coarse class only: STORAGE | DATA | OTHER. Never a raw error message. */
  receiptLastErrorClass: string | null;
}

/** POST /payments/:id/receipt/retry (payment.record; owner/admin/bursar) — idempotent, never a second number. */
export interface RetryPaymentReceiptResultDto extends PaymentReceiptStateDto {
  paymentId: string;
}

/** A receipt entry in the guardian invoice list (web portal and the native app). */
export interface PortalReceiptEntryDto extends PaymentReceiptStateDto {
  paymentId: string;
  method: string;
  amountKobo: number;
  appliedKobo: number;
  unappliedKobo: number;
  /** Surplus held as student credit (docs/modules/student-credit.md), kobo. */
  creditGrantedKobo?: number;
  paidAt: string | null;
  /** True when GET /portal/students/:studentId/payments/:paymentId/receipt.pdf will answer 200. */
  receiptAvailable: boolean;
}

// ---------------------------------------------------------------------------
// 3. Pending claims for the finance surfaces
// ---------------------------------------------------------------------------

/** GET /finance/bank-transfers/summary — owner/admin/bursar; this school only. */
export interface BankTransferPendingSummaryDto {
  pendingCount: number;
  oldestPendingAt: string | null;
  /** Oldest first, at most 50. `truncated` when more invoices have pending claims. */
  invoices: {
    invoiceId: string;
    studentId: string;
    studentName: string;
    pendingCount: number;
    oldestPendingAt: string;
  }[];
  truncated: boolean;
}

/** `invoiceIds` is a comma-separated list of 1–100 invoice uuids; the API rejects anything else with 400. */
export const pendingCountsQuerySchema = z.object({ invoiceIds: z.string().min(36).max(4000) });

/** Splits and validates the list; throws nothing, returns null when it is not 1–100 uuids. */
export function parsePendingCountInvoiceIds(raw: string): string[] | null {
  const ids = raw.split(",").map((x) => x.trim()).filter(Boolean);
  if (ids.length < 1 || ids.length > 100) return null;
  return ids.every((id) => idSchema.safeParse(id).success) ? [...new Set(ids)] : null;
}
/** GET /finance/bank-transfers/pending-counts?invoiceIds=a,b,c (≤ 100) → counts by invoice id (0 when none). */
export interface BankTransferPendingCountsDto {
  counts: Record<string, number>;
}

// ---------------------------------------------------------------------------
// 4. Student finance search
// ---------------------------------------------------------------------------

export const studentFinanceSearchSchema = z.object({
  /** Matches the START of a first, middle or last name or of the admission number, case-insensitively; "ada ob" matches Ada Obi. Empty lists alphabetically. */
  q: z.string().trim().max(80).default(""),
  page: z.coerce.number().int().positive().max(1000).default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});
export type StudentFinanceSearchInput = z.infer<typeof studentFinanceSearchSchema>;

/**
 * NO_CURRENT_TERM — the school has no term marked current: only arrears are shown.
 * NO_INVOICE      — a current term exists and this student has no (non-cancelled) invoice in it.
 * UNPAID | PARTIAL | PAID — the current-term invoice(s) position (worst wins: UNPAID > PARTIAL > PAID).
 */
export type StudentCurrentTermState = "NO_CURRENT_TERM" | "NO_INVOICE" | "UNPAID" | "PARTIAL" | "PAID";

export interface StudentFinanceInvoiceDto {
  invoiceId: string;
  termName: string;
  academicYearLabel: string;
  status: string;
  supplementary: boolean;
  totalDueKobo: number;
  totalPaidKobo: number;
  balanceKobo: number;
  dueDate: string | null;
  pendingBankTransferClaims: number;
}

export interface StudentFinanceRowDto {
  studentId: string;
  name: string;
  admissionNumber: string;
  className: string | null;
  currentTermState: StudentCurrentTermState;
  /** Current-term invoices (any status except cancelled/refunded, paid ones included). */
  currentInvoices: StudentFinanceInvoiceDto[];
  /** Prior terms and sessions: ONLY invoices with money still owing. Cleared and cancelled history is never listed. */
  arrears: StudentFinanceInvoiceDto[];
  /** Sum of balanceKobo over currentInvoices and arrears. */
  outstandingKobo: number;
  /** Any invoice (current or arrears) still payable. */
  hasOpenInvoices: boolean;
}

export interface StudentFinanceSearchResultDto {
  /** The authoritative current term (the one the school marked current), or null. */
  currentTerm: { id: string; name: string; academicYearLabel: string } | null;
  total: number;
  page: number;
  limit: number;
  data: StudentFinanceRowDto[];
}

// ---------------------------------------------------------------------------
// 5. Guardian payment options, server-side, independent of public links
// ---------------------------------------------------------------------------

export type PaystackUnavailableReason = "PAYSTACK_NOT_ENABLED" | "INVOICE_NOT_PAYABLE";

export interface PortalPaymentOptionDto {
  invoiceId: string;
  termName: string;
  academicYearLabel: string;
  /** True for the school's current term; arrears of earlier terms/sessions are false and still payable. */
  isCurrentTerm: boolean;
  supplementary: boolean;
  status: string;
  totalDueKobo: number;
  balanceKobo: number;
  dueDate: string | null;
  targets: { installmentId: string | null; label: string; payableKobo: number }[];
  methods: {
    paystack: { available: boolean; unavailableReason: PaystackUnavailableReason | null };
    bankTransfer: { available: boolean; unavailableReason: BankTransferUnavailableReason | "INVOICE_NOT_PAYABLE" | null };
  };
  pendingBankTransferClaims: number;
}

/** GET /portal/students/:studentId/payment-options — every invoice with money still owing, current term and arrears. */
export interface PortalPaymentOptionsDto {
  studentId: string;
  invoices: PortalPaymentOptionDto[];
}

// ---------------------------------------------------------------------------
// 6. Re-pointing verified unapplied funds (PR #605 phase 2, C6 / T3)
// ---------------------------------------------------------------------------

/**
 * POST /finance/bank-transfers/:id/repoint (owner / admin / bursar).
 * Moves the whole verified amount of an APPROVED claim whose funds were held
 * unapplied against a CANCELLED invoice onto its live replacement invoice.
 * The claim keeps its original invoiceId (the record of what was claimed);
 * the payment's allocation moves, via the shared re-application primitive,
 * with the original attribution preserved on the reconciliation exception row
 * and in audit metadata. Partial re-points are refused: re-point the whole
 * verified amount or refund it (BANK_TRANSFER_REPOINT_PARTIAL).
 */
export const repointBankTransferClaimSchema = z
  .object({
    replacementInvoiceId: idSchema,
    reason: z.string().trim().min(5).max(500),
    confirm: z.literal(true),
  })
  .strict();
export type RepointBankTransferClaimInput = z.infer<typeof repointBankTransferClaimSchema>;

export interface RepointBankTransferClaimResultDto {
  claim: StaffBankTransferClaimDto;
  paymentId: string;
  appliedKobo: number;
  unappliedKobo: number;
  /** Surplus held as student credit (docs/modules/student-credit.md), kobo. */
  creditGrantedKobo?: number;
  sourceInvoiceId: string;
  replacementInvoiceId: string;
  receiptIssued: boolean;
  receiptNumber: string | null;
  /** True when the funds were already re-pointed by an earlier identical call. */
  replayed: boolean;
}

/** Where an approved claim's verified funds ended up. */
export type BankTransferUnappliedDisposition = "HELD_FOR_REPLACEMENT" | "APPLIED_TO_REPLACEMENT" | "REFUNDED" | "HELD_AS_CREDIT";
