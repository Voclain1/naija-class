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
  UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import {
  BANK_TRANSFER_LIMITS,
  createBankTransferCheckoutSchema,
  submitBankTransferClaimSchema,
  startPublicOnlinePaymentSchema,
  type StartPublicOnlinePaymentInput,
  type CreateBankTransferCheckoutInput,
  type PublicBankTransferCheckoutDto,
  type PublicBankTransferClaimDto,
  type PublicPaymentPageDto,
  type SubmitBankTransferClaimInput,
} from "@school-kit/types";

import { UploadErrorFilter } from "../../common/upload-error.filter.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { sendReceiptPdf } from "../payments/receipt-pdf-response.js";
import { PublicPaymentLinksService } from "./public-payment-links.service.js";

const UPLOAD = { limits: { fileSize: BANK_TRANSFER_LIMITS.proofMaxBytes, files: 1, fields: 8, parts: 12 } };

// NO guard, by design: the token in the path is the credential
// (docs/direct-bank-transfer-api.md §11). Every route resolves it first, so an
// unknown token is a uniform 404 and an expired/revoked one a 410; per-client
// rate limits sit on every route, and claims are capped per link per day.
@Controller("public/pay/:token")
export class PublicPaymentsController {
  constructor(private readonly links: PublicPaymentLinksService) {}

  @Get()
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  page(@Param("token") token: string, @Res({ passthrough: true }) res: Response): Promise<PublicPaymentPageDto> {
    res.set("Cache-Control", "no-store");
    return this.links.page(token);
  }

  @Post("online")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  online(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(startPublicOnlinePaymentSchema)) body: StartPublicOnlinePaymentInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.set("Cache-Control", "no-store");
    return this.links.startOnline(token, body);
  }

  @Post("online/:attemptId/verify")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  verifyOnline(@Param("token") token: string, @Param("attemptId") id: string, @Res({ passthrough: true }) res: Response) {
    res.set("Cache-Control", "no-store");
    return this.links.verifyOnline(token, id);
  }

  @Get("online/:attemptId/receipt.pdf")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async onlineReceipt(@Param("token") token: string, @Param("attemptId") id: string, @Res() res: Response) {
    const { filename, pdf } = await this.links.onlineReceipt(token, id);
    sendReceiptPdf(res, filename, pdf);
  }

  @Post("bank-transfer/checkout")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  checkout(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(createBankTransferCheckoutSchema)) body: CreateBankTransferCheckoutInput,
    @Ip() ip: string,
  ): Promise<PublicBankTransferCheckoutDto> {
    return this.links.checkout(token, body.installmentId ?? null, { ipAddress: ip });
  }

  @Post("bank-transfer/checkouts/:checkoutId/claims")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(FileInterceptor("proof", UPLOAD))
  @UseFilters(new UploadErrorFilter("5 MB"))
  async submit(
    @Param("token") token: string,
    @Param("checkoutId") checkoutId: string,
    @Body(new ZodValidationPipe(submitBankTransferClaimSchema)) body: SubmitBankTransferClaimInput,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicBankTransferClaimDto> {
    const out = await this.links.submit(token, checkoutId, body, file ? { buffer: file.buffer } : undefined, key, { ipAddress: ip });
    res.status(out.replayed ? 200 : 201);
    return out.claim;
  }

  @Get("bank-transfer/claims/:claimId")
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  claim(@Param("token") token: string, @Param("claimId") claimId: string, @Res({ passthrough: true }) res: Response): Promise<PublicBankTransferClaimDto> {
    res.set("Cache-Control", "no-store");
    return this.links.claim(token, claimId);
  }

  @Post("bank-transfer/claims/:claimId/resubmit")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @UseInterceptors(FileInterceptor("proof", UPLOAD))
  @UseFilters(new UploadErrorFilter("5 MB"))
  async resubmit(
    @Param("token") token: string,
    @Param("claimId") claimId: string,
    @Body(new ZodValidationPipe(submitBankTransferClaimSchema)) body: SubmitBankTransferClaimInput,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicBankTransferClaimDto> {
    const out = await this.links.resubmit(token, claimId, body, file ? { buffer: file.buffer } : undefined, key, { ipAddress: ip });
    res.status(out.replayed ? 200 : 201);
    return out.claim;
  }

  @Get("claims/:claimId/receipt.pdf")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  async receipt(@Param("token") token: string, @Param("claimId") claimId: string, @Res() res: Response): Promise<void> {
    const { filename, pdf } = await this.links.receipt(token, claimId);
    sendReceiptPdf(res, filename, pdf);
  }
}
