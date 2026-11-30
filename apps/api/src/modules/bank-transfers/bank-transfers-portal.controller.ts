import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Ip,
  Param,
  Post,
  Res,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import {
  BANK_TRANSFER_LIMITS,
  createBankTransferCheckoutSchema,
  submitBankTransferClaimSchema,
  type CreateBankTransferCheckoutInput,
  type ParentBankTransferAvailabilityDto,
  type ParentBankTransferCheckoutDto,
  type ParentBankTransferClaimDto,
  type SubmitBankTransferClaimInput,
} from "@school-kit/types";

import { CurrentGuardian } from "../../common/auth/current-guardian.decorator.js";
import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context.js";
import { GuardianAuthGuard } from "../../common/auth/guardian-auth.guard.js";
import { UploadErrorFilter } from "../../common/upload-error.filter.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { BankTransferParentService } from "./bank-transfer-parent.service.js";

// The parent's Direct Bank Transfer surface. Guardian bearer auth; every
// service call re-proves the guardian is linked to the student the row belongs
// to and answers 404 (never 403) when they are not.
const UPLOAD = {
  limits: { fileSize: BANK_TRANSFER_LIMITS.proofMaxBytes, files: 1, fields: 8, parts: 12 },
};

@Controller("portal")
@UseGuards(GuardianAuthGuard)
export class BankTransfersPortalController {
  constructor(private readonly service: BankTransferParentService) {}

  @Get("students/:studentId/invoices/:invoiceId/bank-transfer")
  availability(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("studentId") studentId: string,
    @Param("invoiceId") invoiceId: string,
  ): Promise<ParentBankTransferAvailabilityDto> {
    return this.service.availability(ctx, studentId, invoiceId);
  }

  @Post("students/:studentId/invoices/:invoiceId/bank-transfer/checkouts")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  createCheckout(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("studentId") studentId: string,
    @Param("invoiceId") invoiceId: string,
    @Body(new ZodValidationPipe(createBankTransferCheckoutSchema)) body: CreateBankTransferCheckoutInput,
    @Ip() ip: string,
  ): Promise<ParentBankTransferCheckoutDto> {
    return this.service.createCheckout(ctx, studentId, invoiceId, body.installmentId ?? null, { ipAddress: ip });
  }

  @Post("bank-transfer/checkouts/:checkoutId/claims")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(FileInterceptor("proof", UPLOAD))
  @UseFilters(new UploadErrorFilter("5 MB"))
  async submit(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("checkoutId") checkoutId: string,
    @Body(new ZodValidationPipe(submitBankTransferClaimSchema)) body: SubmitBankTransferClaimInput,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ParentBankTransferClaimDto> {
    const out = await this.service.submitClaim(ctx, checkoutId, body, file ? { buffer: file.buffer } : undefined, key, {
      ipAddress: ip,
    });
    res.status(out.replayed ? 200 : 201);
    return out.claim;
  }

  @Get("bank-transfer/claims/:claimId")
  getClaim(@CurrentGuardian() ctx: GuardianAuthContext, @Param("claimId") claimId: string): Promise<ParentBankTransferClaimDto> {
    return this.service.getClaim(ctx, claimId);
  }

  @Post("bank-transfer/claims/:claimId/resubmit")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(FileInterceptor("proof", UPLOAD))
  @UseFilters(new UploadErrorFilter("5 MB"))
  async resubmit(
    @CurrentGuardian() ctx: GuardianAuthContext,
    @Param("claimId") claimId: string,
    @Body(new ZodValidationPipe(submitBankTransferClaimSchema)) body: SubmitBankTransferClaimInput,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ParentBankTransferClaimDto> {
    const out = await this.service.resubmit(ctx, claimId, body, file ? { buffer: file.buffer } : undefined, key, {
      ipAddress: ip,
    });
    res.status(out.replayed ? 200 : 201);
    return out.claim;
  }
}
