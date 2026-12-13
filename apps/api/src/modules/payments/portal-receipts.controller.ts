import { Controller, Get, Param, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";

import { withTenant } from "@school-kit/db";
import { NotFoundError } from "@school-kit/types";

import { CurrentGuardian } from "../../common/auth/current-guardian.decorator.js";
import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context.js";
import { GuardianAuthGuard } from "../../common/auth/guardian-auth.guard.js";
import { sendReceiptPdf } from "./receipt-pdf-response.js";
import { ReceiptPdfService } from "./receipt-pdf.service.js";

// A guardian's receipt PDF. Three independent checks: the guardian is signed in,
// is linked to THIS student, and the payment belongs to THAT student. Any miss
// is a 404, so a receipt's existence is never disclosed.
@Controller("portal")
@UseGuards(GuardianAuthGuard)
export class PortalReceiptsController {
  constructor(private readonly receipts: ReceiptPdfService) {}

  @Get("students/:studentId/payments/:paymentId/receipt.pdf")
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  async download(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("studentId") studentId: string,
    @Param("paymentId") paymentId: string,
    @Res() res: Response,
  ): Promise<void> {
    await withTenant(ctx.schoolId, async (db) => {
      const link = await db.studentGuardian.findFirst({ where: { guardianId: ctx.guardianId, studentId }, select: { guardianId: true } });
      if (!link) throw new NotFoundError("Receipt not found.");
    });
    const { filename, pdf } = await this.receipts.render(ctx.schoolId, paymentId, { studentId });
    sendReceiptPdf(res, filename, pdf);
  }
}
