import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import { ConflictError, NotFoundError } from "@school-kit/types";

import { invoiceAllocatedTotal } from "./payment-invoice-allocations.js";
import { buildReceiptData } from "./receipt.js";
import { buildReceiptPdf } from "./receipt-pdf.js";

// Renders an ISSUED receipt as a PDF on demand (nothing is stored). The caller
// has already proved WHO may see it; this proves WHAT: the payment must be a
// confirmed, applied one of the stated student, with a receipt number already
// issued. A reversed (refunded) payment, a pending one, and one whose money is
// entirely unapplied have no downloadable receipt.
@Injectable()
export class ReceiptPdfService {
  async render(
    schoolId: string,
    paymentId: string,
    scope: { studentId: string },
  ): Promise<{ filename: string; pdf: Buffer }> {
    const built = await withTenant(schoolId, async (db) => {
      const payment = await db.payment.findUnique({
        where: { id: paymentId },
        select: { id: true, schoolId: true, studentId: true, invoiceId: true, status: true, allocatedKobo: true, receiptNumber: true, createdAt: true },
      });
      // Another student's, another school's and a non-existent payment look the same.
      if (!payment || payment.schoolId !== schoolId || payment.studentId !== scope.studentId) {
        throw new NotFoundError("Receipt not found.");
      }
      if (payment.status !== "SUCCESS" || payment.allocatedKobo === 0 || !payment.invoiceId) throw new NotFoundError("Receipt not found.");
      if (!payment.receiptNumber) {
        throw new ConflictError("RECEIPT_NOT_AVAILABLE", "This receipt is not ready yet. Please try again shortly.");
      }
      const totalPaidAfter = await invoiceAllocatedTotal(db, schoolId, payment.invoiceId, payment.createdAt);
      const data = await buildReceiptData(db, { schoolId, paymentId, totalPaidAfter, receiptNumber: payment.receiptNumber, logoDataUri: null });
      return { number: payment.receiptNumber, data };
    });
    return {
      filename: `receipt-${built.number.replace(/[^A-Za-z0-9-]+/g, "-")}.pdf`,
      pdf: buildReceiptPdf(built.data),
    };
  }
}
