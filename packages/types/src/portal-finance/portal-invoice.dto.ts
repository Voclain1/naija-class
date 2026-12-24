// Phase 4 / Slice 4 — guardian-facing invoice shape, returned by
// GET /portal/students/:id/invoices.
//
// Deliberately narrower than the admin-facing InvoiceDto (finance/
// invoice.dto.ts): drops schoolId (redundant — the guardian already knows
// their own school from the session) and issuedBy (a staff User id,
// internal, not useful to a parent). Adds a resolved `term` ref in place
// of a bare termId — a raw UUID answers nothing when a parent asks "which
// term is this," same reasoning CurrentEnrollmentRefDto already applies
// to enrollments.
//
// Reuses InvoiceLineItemDto/DiscountSnapshotDto as-is (finance/
// invoice.dto.ts) — nothing sensitive in either (categoryName, feeName,
// amount, discount rule name/amount): this is the guardian's own child's
// money data, not another family's, so the exclusion discipline here is
// about internal/staff-operational fields, not about the guardian's own
// entitlement to see it.
//
// "Fee structure" (phase-4.md's Slice 4 scope) is deliberately NOT a
// separate DTO/endpoint — each invoice's `items` array already is the fee
// structure as applied to that student for that term. See this slice's
// plan-first §2 for the full reasoning.

import type { PortalReceiptEntryDto } from "../bank-transfer/v1-2.js";
import type {
  InvoiceLineItemDto,
  InvoiceStatus,
} from "../finance/invoice.dto.js";
import type { StudentWalletPaymentPreference } from "../finance/student-credit.dto.js";

export interface PortalInvoiceTermRefDto {
  id: string;
  name: string;
  sequence: number;
}

export interface PortalInvoiceInstallmentDto {
  id: string;
  amount: number;
  amountPaid: number;
  outstanding: number;
  dueDate: string;
  paymentHistory?: {
    id: string;
    allocatedKobo: number;
    paidAt: Date | null;
    status: "SUCCESS" | "REVERSED";
    receiptNumber: string | null;
  }[];
}

export interface PortalInvoiceDto {
  id: string;
  studentId: string;
  term: PortalInvoiceTermRefDto;
  /**
   * Phase 9 / CP5.1 — a supplementary invoice for charges (transport, an
   * excursion) raised after the term's invoice went out. The parent sees it
   * labelled, beside the term invoice, and pays it the same way.
   */
  supplementary: boolean;
  status: InvoiceStatus;
  items: InvoiceLineItemDto[];
  totalAmount: number; // kobo
  totalDiscount: number; // kobo
  totalDue: number; // kobo
  totalPaid: number; // kobo
  installments?: PortalInvoiceInstallmentDto[];
  /** v1.2: every confirmed payment on this invoice with its receipt status, for the web portal and the native app. */
  receipts?: PortalReceiptEntryDto[];
  /** v1.2: bank-transfer claims waiting for the school to check them. */
  pendingBankTransferClaims?: number;
  dueDate: string | null; // ISO date string (DATE col, no time)
  issuedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

// No pagination — same reasoning as PortalStudentListResponse: a student
// has a small, bounded number of invoices (roughly one per term), not a
// roster-scale list.
/** One student-credit ledger line a guardian may see (docs/modules/student-credit.md). */
export interface PortalStudentCreditEntryDto {
  id: string;
  kind: string;
  amountKobo: number; // signed
  targetInvoiceId: string | null;
  /** True when this GRANT came from a parent wallet top-up, not an overpayment. */
  walletTopUp?: boolean;
  createdAt: Date;
}

/**
 * The student's wallet as a guardian may see it. Present on every guardian
 * invoice payload (never the student portal's): `enabled` is the school's
 * student-credit switch, `topUpAvailable` additionally requires Paystack
 * checkout to be live for the school, and `paymentPreference` orders the
 * portal calls to action. Balance/history stay readable while disabled so
 * held money is never stranded behind a hidden card.
 */
export interface PortalStudentWalletDto {
  enabled: boolean;
  topUpAvailable: boolean;
  balanceKobo: number;
  paymentPreference: StudentWalletPaymentPreference;
  /** Static collection identity (collection-alternative.md). */
  collectionReference?: string;
  collectionDisplayName?: string;
  settlement?: { bankName: string; accountName: string; accountNumber: string } | null;
}

export interface PortalInvoiceListResponse {
  data: PortalInvoiceDto[];
  /**
   * Student credit held for this child, kobo. Guardians only — the student
   * portal never carries credit (no fees for students). Present only when
   * the child has credit entries; readable even if the feature is off.
   */
  creditBalanceKobo?: number;
  creditEntries?: PortalStudentCreditEntryDto[];
  wallet?: PortalStudentWalletDto;
  /** Financial history for withdrawn invoices, separate from payable bills. Guardians only. */
  historicalReceipts?: PortalReceiptEntryDto[];
  /** Pending claims for withdrawn invoices, without exposing a payable invoice. Guardians only. */
  withdrawnPendingTransferCount?: number;
}
