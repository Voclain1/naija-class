import { Controller, Get, Param, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";

import { withTenant } from "@school-kit/db";
import { NotFoundError } from "@school-kit/types";

import { CurrentGuardian } from "../../common/auth/current-guardian.decorator.js";
import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context.js";
import { GuardianAuthGuard } from "../../common/auth/guardian-auth.guard.js";
import { sendInvoiceFile } from "../invoices/invoice-file-response.js";
import { InvoicePdfService } from "../invoices/invoice-pdf.service.js";

// A guardian's invoice downloads. Same three independent checks as the receipt
// PDF: signed in, linked to THIS student, and the invoice belongs to THAT
// student (the service scopes every id by student). Any miss is a 404, so an
// invoice's existence is never disclosed. Drafts are never served to a family.
@Controller("portal")
@UseGuards(GuardianAuthGuard)
export class PortalInvoicePdfController {
  constructor(private readonly pdfs: InvoicePdfService) {}

  private async assertLinked(ctx: GuardianAuthContext, studentId: string): Promise<void> {
    await withTenant(ctx.schoolId, async (db) => {
      const link = await db.studentGuardian.findFirst({ where: { guardianId: ctx.guardianId, studentId }, select: { guardianId: true } });
      if (!link) throw new NotFoundError("Invoice not found.");
    });
  }

  @Get("students/:studentId/invoices/:invoiceId/invoice.pdf")
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async downloadOne(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("studentId") studentId: string,
    @Param("invoiceId") invoiceId: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.assertLinked(ctx, studentId);
    const { filename, pdf } = await this.pdfs.render(ctx.schoolId, invoiceId, { studentId, issuedOnly: true });
    sendInvoiceFile(res, "pdf", filename, pdf);
  }

  @Get("students/:studentId/invoices.zip")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  async downloadAll(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("studentId") studentId: string,
    @Res() res: Response,
  ): Promise<void> {
    await this.assertLinked(ctx, studentId);
    const { filename, zip } = await this.pdfs.renderZipForStudent(ctx.schoolId, studentId);
    sendInvoiceFile(res, "zip", filename, zip);
  }
}
