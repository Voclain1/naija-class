import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import {
  billWaitingChargesSchema,
  generateInvoicesSchema,
  previewWaitingChargesSchema,
  type BillWaitingChargesInput,
  type BillWaitingChargesResponseDto,
  type PreviewWaitingChargesInput,
  type WaitingChargesPreviewDto,
  listInvoicesSchema,
  previewInvoicesSchema,
  type GenerateInvoicesInput,
  type GenerateInvoicesResponseDto,
  type InvoiceDto,
  type ListInvoicesInput,
  type PaginatedInvoicesDto,
  type PreviewInvoicesInput,
  type PreviewLineDto,
  type PaymentLinkStateDto,
  type RegenerateInvoiceResponseDto,
  regenerateInvoiceSchema,
  DirectDiscountInvoiceSchema,
  ProposeInvoiceAdjustmentSchema,
  DecideInvoiceAdjustmentSchema,
  ReverseInvoiceAdjustmentSchema,
  type DirectDiscountInvoiceInput,
  ProposeInvoiceAdjustmentInput,
  type DecideInvoiceAdjustmentInput,
  type ReverseInvoiceAdjustmentInput,
  type RegenerateInvoiceInput,
  type RegenerateInvoicePreviewDto,
  type StuckPaymentLinkDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { FinanceOption } from "../../common/auth/finance-visibility.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { InvoiceGenerationService } from "./invoice-generation.service.js";
import { InvoiceAdjustmentService } from "./invoice-adjustment.service.js";
import { sendInvoiceFile } from "./invoice-file-response.js";
import { InvoicePdfService, MAX_BULK_INVOICES } from "./invoice-pdf.service.js";
import { PaymentLinksService } from "./payment-links.service.js";

const bulkInvoicePdfSchema = z.object({
  invoiceIds: z.array(z.string().uuid()).min(1).max(MAX_BULK_INVOICES),
});
const invoiceLifecycleSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(50),
  action: z.enum(["archive", "restore", "delete-draft"]),
  reason: z.string().trim().min(5).max(500).optional(),
  confirm: z.literal(true).optional(),
}).refine((input) => Boolean(input.reason) === Boolean(input.confirm), {
  message: "Supply a reason and explicit confirmation together, or omit both to preview.",
});

type BulkInvoicePdfInput = z.infer<typeof bulkInvoicePdfSchema>;

// Manual bypass for a stuck ARCHIVE_PENDING link (PR #605 phase 2, C7):
// only after 24 h of failed archive attempts, with a reason and explicit
// confirmation, audited as payment-link.archive-bypass. The old link stays
// ARCHIVE_PENDING and the sweeper keeps retrying it.
const paymentLinkBypassSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  confirm: z.literal(true),
});
type PaymentLinkBypassInput = z.infer<typeof paymentLinkBypassSchema>;

@Controller("invoices")
@UseGuards(AuthGuard, PermissionsGuard)
export class InvoicesController {
  constructor(
    private readonly service: InvoiceGenerationService,
    private readonly paymentLinks: PaymentLinksService,
    private readonly pdfs: InvoicePdfService,
    private readonly adjustments: InvoiceAdjustmentService,
  ) {}

  // ─── Static sub-paths first (before /:id) ─────────────────────────────────
  // NestJS matches routes in declaration order: "arm/preview" and "arm/generate"
  // must be declared before ":id" and ":id/cancel" to avoid "arm" being captured
  // as an ID parameter.

  @Post("lifecycle")
  @HttpCode(200)
  @Permissions("invoice.cancel")
  async lifecycle(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(invoiceLifecycleSchema)) input: z.infer<typeof invoiceLifecycleSchema>,
    @Ip() ip: string,
  ) {
    return this.service.manageLifecycle(authCtx, input.ids, input.action, input.reason, ip);
  }

  @Get("arm/preview")
  @Permissions("invoice.read")
  async preview(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(previewInvoicesSchema)) query: PreviewInvoicesInput,
  ): Promise<PreviewLineDto[]> {
    return this.service.previewForArm(authCtx, query);
  }

  @Post("arm/generate")
  @HttpCode(201)
  @Permissions("invoice.issue")
  async generate(
    @Body(new ZodValidationPipe(generateInvoicesSchema)) dto: GenerateInvoicesInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<GenerateInvoicesResponseDto> {
    return this.service.generateForArm(authCtx, dto, { ipAddress: ip });
  }

  // Phase 9 / CP5.1 — supplementary invoices for charges raised after the
  // term invoice went out (docs/modules/phase-9.md §13 CP5-D3).
  @Get("waiting-charges")
  @Permissions("invoice.read")
  async previewWaitingCharges(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(previewWaitingChargesSchema)) query: PreviewWaitingChargesInput,
  ): Promise<WaitingChargesPreviewDto> {
    return this.service.previewWaitingCharges(authCtx, query);
  }

  @Post("waiting-charges/bill")
  @HttpCode(201)
  @Permissions("invoice.issue")
  async billWaitingCharges(
    @Body(new ZodValidationPipe(billWaitingChargesSchema)) dto: BillWaitingChargesInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<BillWaitingChargesResponseDto> {
    return this.service.billWaitingCharges(authCtx, dto, { ipAddress: ip });
  }

  // Stuck payment links (PR #605 phase 2, C7): ARCHIVE_PENDING links whose
  // Paystack archival keeps failing, so staff can see what is blocking
  // replacements instead of guessing. Declared here, before ":id".
  @Get("payment-links/stuck")
  @Permissions("payment.read")
  async listStuckPaymentLinks(
    @CurrentUser() authCtx: AuthContext,
  ): Promise<StuckPaymentLinkDto[]> {
    return this.paymentLinks.listStuck(authCtx);
  }

  // Bulk download: the named invoices as one zip of PDFs. A POST because the ids
  // are a body, not a URL. Audited as one row (a count, no names or amounts).
  @Post("bulk-pdf")
  @HttpCode(200)
  @Permissions("invoice.read")
  @FinanceOption("reports_export")
  async bulkPdf(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(bulkInvoicePdfSchema)) dto: BulkInvoicePdfInput,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const { filename, zip } = await this.pdfs.renderZip(authCtx, dto.invoiceIds, { ipAddress: ip });
    sendInvoiceFile(res, "zip", filename, zip);
  }

  // ─── Dynamic routes ────────────────────────────────────────────────────────

  @Get()
  @Permissions("invoice.read")
  @FinanceOption("invoices")
  async list(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listInvoicesSchema)) query: ListInvoicesInput,
  ): Promise<PaginatedInvoicesDto> {
    return this.service.findAll(authCtx, query);
  }

  @Get(":id")
  @Permissions("invoice.read")
  @FinanceOption("invoices")
  async findById(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
  ): Promise<InvoiceDto> {
    return this.service.findById(authCtx, id);
  }

  @Get(":id/pdf")
  @Permissions("invoice.read")
  @FinanceOption("invoices")
  async downloadPdf(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Res() res: Response,
  ): Promise<void> {
    const { filename, pdf } = await this.pdfs.render(authCtx.schoolId, id);
    sendInvoiceFile(res, "pdf", filename, pdf);
  }

  @Get(":id/payment-link")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async getPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.get(authCtx, id);
  }

  @Post(":id/payment-link")
  @Permissions("payment.record")
  async createPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.create(authCtx, id, { ipAddress: ip });
  }

  @Post(":id/payment-link/archive")
  @Permissions("payment.record")
  async archivePaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.archive(authCtx, id, { ipAddress: ip });
  }

  @Post(":id/payment-link/replacement-bypass")
  @HttpCode(200)
  @Permissions("payment.record")
  async bypassStuckPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(paymentLinkBypassSchema)) body: PaymentLinkBypassInput,
    @Ip() ip: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.createReplacementBypass(authCtx, id, body, { ipAddress: ip });
  }

  @Get(":id/installments/:installmentId/payment-link")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async getInstallmentPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Param("installmentId") installmentId: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.get(authCtx, id, installmentId);
  }

  @Post(":id/installments/:installmentId/payment-link")
  @Permissions("payment.record")
  async createInstallmentPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Param("installmentId") installmentId: string,
    @Ip() ip: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.create(authCtx, id, { ipAddress: ip }, installmentId);
  }

  @Post(":id/installments/:installmentId/payment-link/archive")
  @Permissions("payment.record")
  async archiveInstallmentPaymentLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Param("installmentId") installmentId: string,
    @Ip() ip: string,
  ): Promise<PaymentLinkStateDto> {
    return this.paymentLinks.archive(authCtx, id, { ipAddress: ip }, installmentId);
  }

  @Get(":id/regenerate/preview")
  @Permissions("invoice.issue")
  async regeneratePreview(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
  ): Promise<RegenerateInvoicePreviewDto> {
    return this.service.previewRegenerateCancelled(authCtx, id);
  }

  @Post(":id/regenerate")
  @Permissions("invoice.issue")
  async regenerate(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Body(new ZodValidationPipe(regenerateInvoiceSchema)) input: RegenerateInvoiceInput = {},
  ): Promise<RegenerateInvoiceResponseDto> {
    const { chargesCarried, previousPlan, ...invoice } = await this.service.regenerateCancelled(authCtx, id, { ipAddress: ip }, input ?? {});
    return { invoice, replacesInvoiceId: id, chargesCarried, previousPlan };
  }

  @Post(":id/cancel")
  @Permissions("invoice.cancel")
  async cancel(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<InvoiceDto> {
    return this.service.cancel(authCtx, id, { ipAddress: ip });
  }

  @Get(":id/adjustments")
  @Permissions("invoice.read")
  async listAdjustments(@Param("id") id: string, @CurrentUser() authCtx: AuthContext) {
    return this.adjustments.list(authCtx, id);
  }

  @Post(":id/adjustments")
  @Permissions("invoice.adjust")
  async proposeAdjustment(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(ProposeInvoiceAdjustmentSchema)) input: ProposeInvoiceAdjustmentInput,
    @Ip() ip: string,
  ) {
    return this.adjustments.propose(authCtx, id, input, ip);
  }

  @Post(":id/adjustments/discount")
  @Permissions("invoice.adjust")
  async discountInvoice(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(DirectDiscountInvoiceSchema)) input: DirectDiscountInvoiceInput,
    @Ip() ip: string,
  ) {
    // Owner/admin only, password-confirmed, no external approval (service-enforced).
    return this.adjustments.discount(authCtx, id, input, ip);
  }

  @Post(":id/adjustments/:adjustmentId/approve")
  @Permissions("invoice.adjust.approve")
  async approveAdjustment(
    @Param("id") id: string,
    @Param("adjustmentId") adjustmentId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(DecideInvoiceAdjustmentSchema)) input: DecideInvoiceAdjustmentInput,
    @Ip() ip: string,
  ) {
    return this.adjustments.approve(authCtx, id, adjustmentId, input ?? {}, ip);
  }

  @Post(":id/adjustments/:adjustmentId/reject")
  @Permissions("invoice.adjust.approve")
  async rejectAdjustment(
    @Param("id") id: string,
    @Param("adjustmentId") adjustmentId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(DecideInvoiceAdjustmentSchema)) input: DecideInvoiceAdjustmentInput,
    @Ip() ip: string,
  ) {
    return this.adjustments.reject(authCtx, id, adjustmentId, input ?? {}, ip);
  }

  @Post(":id/adjustments/:adjustmentId/reverse")
  @Permissions("invoice.adjust.approve")
  async reverseAdjustment(
    @Param("id") id: string,
    @Param("adjustmentId") adjustmentId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(ReverseInvoiceAdjustmentSchema)) input: ReverseInvoiceAdjustmentInput,
    @Ip() ip: string,
  ) {
    return this.adjustments.reverse(authCtx, id, adjustmentId, input, ip);
  }
}
