import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { listPaymentExceptions, paymentExceptionReviewSchema, reviewPaymentException, type PaymentExceptionReview } from "./payment-exceptions.js";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  listPaymentsSchema,
  listReceiptsSchema,
  recordManualPaymentSchema,
  type ListPaymentsInput,
  type ListReceiptsInput,
  type ReceiptListResponse,
  type ReissueReceiptResultDto,
  type PaginatedPaymentsDto,
  type ManualPaymentResultDto,
  type PaymentDto,
  type PaymentReceiptUrlDto,
  type RecordManualPaymentInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { assertFinanceOption, FinanceOption } from "../../common/auth/finance-visibility.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { PaymentsService } from "./payments.service.js";

@Controller("payments")
@UseGuards(AuthGuard, PermissionsGuard)
export class PaymentsController {
  constructor(private readonly service: PaymentsService) {}

  // ─── Static sub-paths first (before /:id) ─────────────────────────────────
  // "manual" must be declared before ":id" so NestJS does not capture the
  // literal string "manual" as an ID parameter.

  @Get()
  @Permissions("payment.read")
  @FinanceOption("payments")
  async list(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listPaymentsSchema)) query: ListPaymentsInput,
  ): Promise<PaginatedPaymentsDto> {
    return this.service.findAll(authCtx, query);
  }

  @Post("manual")
  @HttpCode(201)
  @Permissions("payment.record")
  @FinanceOption("record_payment")
  async recordManual(
    @Body(new ZodValidationPipe(recordManualPaymentSchema)) dto: RecordManualPaymentInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<ManualPaymentResultDto> {
    return this.service.recordManual(authCtx, dto, { ipAddress: ip });
  }

  // Branded receipts (docs/modules/branded-receipts.md) — owner/admin/bursar,
  // enforced in the service on top of the permission. Declared before ":id".
  @Get("receipts")
  @Permissions("payment.read")
  @FinanceOption("receipts")
  async listReceipts(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listReceiptsSchema)) query: ListReceiptsInput,
  ): Promise<ReceiptListResponse> {
    return this.service.listReceipts(authCtx, query);
  }

  @Get("invoice/:invoiceId/reconciliation")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async listReconciliation(@CurrentUser() authCtx: AuthContext, @Param("invoiceId") invoiceId: string) {
    await assertFinanceOption(authCtx, "payments");
    return listPaymentExceptions(authCtx.schoolId, invoiceId);
  }

  @Post("invoice/:invoiceId/reconciliation/review")
  @Permissions("payment.record")
  @HttpCode(200)
  async reviewReconciliation(
    @CurrentUser() authCtx: AuthContext,
    @Param("invoiceId") invoiceId: string,
    @Body(new ZodValidationPipe(paymentExceptionReviewSchema)) review: PaymentExceptionReview,
  ) {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return reviewPaymentException(authCtx.schoolId, authCtx.userId, invoiceId, review);
  }

  // ─── Dynamic routes ────────────────────────────────────────────────────────

  @Get(":id")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async findById(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
  ): Promise<PaymentDto> {
    return this.service.findById(authCtx, id);
  }

  @Get(":id/receipt")
  @Permissions("payment.read")
  @FinanceOption("receipts")
  async getReceiptUrl(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
  ): Promise<PaymentReceiptUrlDto> {
    return this.service.getReceiptUrl(authCtx, id);
  }

  // v1.2: idempotent retry of a missing receipt (never a second number). Declared before ":id" routes.
  @Post(":id/receipt/retry")
  @HttpCode(200)
  @Permissions("payment.record")
  async retryReceipt(@CurrentUser() authCtx: AuthContext, @Param("id") id: string) {
    return this.service.retryReceipt(authCtx, id);
  }

  // Re-issue in the current design; keeps the number and date (D4). Audited.
  @Post(":id/receipt/reissue")
  @HttpCode(200)
  @Permissions("payment.record")
  async reissueReceipt(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<ReissueReceiptResultDto> {
    return this.service.reissueReceipt(authCtx, id, { ipAddress: ip });
  }
}
