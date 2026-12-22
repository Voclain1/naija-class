import type { InvoiceStatus } from "@school-kit/types";

// Derives the correct InvoiceStatus from totalPaid, totalDue, and an optional
// dueDate. CANCELLED and REFUNDED are terminal — the caller must reject payment
// before reaching this function (it is never called for terminal invoices).
//
// dueDate is optional (absent for payment-recording callers that never go DOWN
// the status ladder). Pass dueDate when the status may need to stay OVERDUE
// after a reversal, i.e. when totalPaid could drop below totalDue.
//
// Lives in its own file (extracted from payments.service.ts, student credit
// Phase B) so StudentCreditService can recompute an invoice without importing
// PaymentsService, which itself calls StudentCreditService on excess paths —
// the two would otherwise be a circular import. payments.service.ts
// re-exports it for existing callers.
export function computeInvoiceStatus(
  totalPaid: number,
  totalDue: number,
  dueDate?: Date | null,
): InvoiceStatus {
  if (totalPaid >= totalDue) return "PAID";
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const isOverdue = !!dueDate && dueDate < today;
  if (totalPaid <= 0) return isOverdue ? "OVERDUE" : "ISSUED";
  return isOverdue ? "OVERDUE" : "PARTIALLY_PAID";
}
