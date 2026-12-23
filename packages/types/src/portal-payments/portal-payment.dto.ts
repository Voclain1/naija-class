// Phase 4 / Slice 5 — guardian-facing payment shape, returned by
// GET /portal/payments/:reference (the post-checkout status poll).
//
// Deliberately narrower than the admin-facing PaymentDto (finance/
// payment.dto.ts): drops schoolId (redundant, same reasoning as
// PortalInvoiceDto), recordedBy (always null for a guardian-initiated
// payment — see PortalPaymentsService's own comment on why; a staff-only
// concept regardless), paystackReference (redundant — the caller already
// has the reference, it's the lookup key), reference (bank-transfer/POS
// reference, always null for a PAYSTACK-method row), and receiptNumber/
// receiptUrl (portal clients use the existing guardian receipt route and
// the coarse receipt status).

import type { PaymentMethod, PaymentPurpose, PaymentStatus, ReceiptStatus } from "../finance/payment.dto.js";

export interface PortalPaymentDto {
  id: string;
  /** Null only for a WALLET top-up. */
  invoiceId: string | null;
  purpose: PaymentPurpose;
  /** Wallet top-up granted to the student's wallet, kobo (SUCCESS WALLET). */
  creditGrantedKobo?: number;
  studentId: string;
  installmentId?: string | null;
  receiptStatus?: ReceiptStatus;
  amount: number; // kobo
  allocatedKobo?: number;
  unappliedKobo?: number;
  method: PaymentMethod;
  status: PaymentStatus;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
