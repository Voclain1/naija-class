import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Post, Put, Query, Res, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import type { Response } from "express";
import {
  approveBankTransferClaimV12Schema,
  bankTransferDuplicateReviewSchema,
  createPublicPaymentLinkSchema,
  listBankTransferClaimsSchema,
  parsePendingCountInvoiceIds,
  pendingCountsQuerySchema,
  repointBankTransferClaimSchema,
  ValidationError,
  rejectBankTransferClaimSchema,
  deleteSectionSettlementSchema,
  settlementSectionSchema,
  updateBankTransferSettingsSchema,
  updateSectionSettlementSchema,
  type ApproveBankTransferClaimV12Input,
  type BankTransferDuplicateReviewInput,
  type BankTransferDuplicateReviewResultDto,
  type ApproveBankTransferClaimResultDto,
  type BankTransferPendingCountsDto,
  type BankTransferPendingSummaryDto,
  type BankTransferProofUrlDto,
  type CreatePublicPaymentLinkInput,
  type PublicPaymentLinkCreatedDto,
  type PublicPaymentLinkDto,
  type BankTransferSettingsDto,
  type ListBankTransferClaimsInput,
  type PaginatedStaffBankTransferClaimsDto,
  type RejectBankTransferClaimInput,
  type RepointBankTransferClaimInput,
  type RepointBankTransferClaimResultDto,
  type StaffBankTransferClaimDto,
  type DeleteSectionSettlementInput,
  type SectionSettlementSettingsDto,
  type UpdateBankTransferSettingsInput,
  type UpdateSectionSettlementInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { BankTransferSettingsService } from "./bank-transfer-settings.service.js";
import { BankTransferStaffService } from "./bank-transfer-staff.service.js";
import { PublicPaymentLinksService } from "./public-payment-links.service.js";

// School settings for Direct Bank Transfer. Reading is finance staff
// (owner / admin / bursar, checked in the service); writing is owner / admin
// only — `school.update` is held by exactly those two — and re-asks for the
// password when the destination account changes.
@Controller("finance/bank-transfer/settings")
@UseGuards(AuthGuard, PermissionsGuard)
export class BankTransferSettingsController {
  constructor(private readonly settings: BankTransferSettingsService) {}

  @Get()
  @Permissions("payment.read")
  get(@CurrentUser() authCtx: AuthContext): Promise<BankTransferSettingsDto> {
    return this.settings.get(authCtx);
  }

  @Put()
  @Permissions("school.update")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  update(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(updateBankTransferSettingsSchema)) body: UpdateBankTransferSettingsInput,
    @Ip() ip: string,
  ): Promise<BankTransferSettingsDto> {
    return this.settings.update(authCtx, body, { ipAddress: ip });
  }

  // Section settlement accounts (docs/modules/section-settlement-routing.md):
  // Nursery & Primary and Secondary can settle to different accounts.
  @Get("sections")
  @Permissions("payment.read")
  getSections(@CurrentUser() authCtx: AuthContext): Promise<SectionSettlementSettingsDto> {
    return this.settings.getSections(authCtx);
  }

  @Put("sections/:section")
  @Permissions("school.update")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  updateSection(
    @CurrentUser() authCtx: AuthContext,
    @Param("section", new ZodValidationPipe(settlementSectionSchema)) section: "NURSERY_PRIMARY" | "SECONDARY",
    @Body(new ZodValidationPipe(updateSectionSettlementSchema)) body: UpdateSectionSettlementInput,
    @Ip() ip: string,
  ): Promise<SectionSettlementSettingsDto> {
    return this.settings.updateSection(authCtx, section, body, { ipAddress: ip });
  }

  @Delete("sections/:section")
  @Permissions("school.update")
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  deleteSection(
    @CurrentUser() authCtx: AuthContext,
    @Param("section", new ZodValidationPipe(settlementSectionSchema)) section: "NURSERY_PRIMARY" | "SECONDARY",
    @Body(new ZodValidationPipe(deleteSectionSettlementSchema)) body: DeleteSectionSettlementInput,
    @Ip() ip: string,
  ): Promise<SectionSettlementSettingsDto> {
    return this.settings.deleteSection(authCtx, section, body.currentPassword, { ipAddress: ip });
  }
}

@Controller("finance/bank-transfers")
@UseGuards(AuthGuard, PermissionsGuard)
export class BankTransfersController {
  constructor(private readonly staff: BankTransferStaffService) {}

  @Get()
  @Permissions("payment.read")
  list(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listBankTransferClaimsSchema)) query: ListBankTransferClaimsInput,
  ): Promise<PaginatedStaffBankTransferClaimsDto> {
    return this.staff.list(authCtx, query);
  }

  // v1.2 (§16): declared before ":id" so "summary" is not read as an id.
  @Get("summary")
  @Permissions("payment.read")
  summary(@CurrentUser() authCtx: AuthContext): Promise<BankTransferPendingSummaryDto> {
    return this.staff.summary(authCtx);
  }

  @Get("pending-counts")
  @Permissions("payment.read")
  pendingCounts(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(pendingCountsQuerySchema)) query: { invoiceIds: string },
  ): Promise<BankTransferPendingCountsDto> {
    const ids = parsePendingCountInvoiceIds(query.invoiceIds);
    if (!ids) throw new ValidationError("invoiceIds must be 1 to 100 comma-separated invoice ids.");
    return this.staff.pendingCounts(authCtx, ids);
  }

  @Get(":id")
  @Permissions("payment.read")
  detail(@CurrentUser() authCtx: AuthContext, @Param("id") id: string): Promise<StaffBankTransferClaimDto> {
    return this.staff.detail(authCtx, id);
  }

  @Get(":id/proof")
  @Permissions("payment.read")
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  proof(@CurrentUser() authCtx: AuthContext, @Param("id") id: string, @Ip() ip: string): Promise<BankTransferProofUrlDto> {
    return this.staff.proofUrl(authCtx, id, { ipAddress: ip });
  }

  // Streams the proof with headers a browser cannot misread: a fixed type taken
  // from the file's own bytes at upload, attachment (never inline), nosniff, a
  // sandboxing CSP, no caching. Audited like the signed-link route.
  @Get(":id/proof/download")
  @Permissions("payment.read")
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  async proofDownload(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.staff.proofDownload(authCtx, id, { ipAddress: ip });
    res
      .status(200)
      .set({
        "Content-Type": file.mime,
        "Content-Disposition": `attachment; filename="transfer-proof-${file.claimId.slice(0, 8)}.${file.ext}"`,
        "Content-Length": String(file.buffer.length),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      })
      .end(file.buffer);
  }

  @Post(":id/proof/rescan")
  @HttpCode(200)
  @Permissions("payment.record")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  rescan(@CurrentUser() authCtx: AuthContext, @Param("id") id: string, @Ip() ip: string) {
    return this.staff.rescanProof(authCtx, id, { ipAddress: ip });
  }

  // Read-only preview of what approval would conclude (hard conflict, candidates, what is required).
  @Post(":id/duplicate-review")
  @HttpCode(200)
  @Permissions("payment.read")
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  duplicateReview(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(bankTransferDuplicateReviewSchema)) body: BankTransferDuplicateReviewInput,
  ): Promise<BankTransferDuplicateReviewResultDto> {
    return this.staff.duplicateReview(authCtx, id, body);
  }

  @Post(":id/approve")
  @HttpCode(200)
  @Permissions("payment.record")
  approve(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(approveBankTransferClaimV12Schema)) body: ApproveBankTransferClaimV12Input,
    @Ip() ip: string,
  ): Promise<ApproveBankTransferClaimResultDto> {
    return this.staff.approve(authCtx, id, body, { ipAddress: ip });
  }

  // Move an approved claim's HELD funds onto a replacement invoice (PR #605
  // phase 2, C6). Body: { replacementInvoiceId, reason, confirm: true }.
  @Post(":id/repoint")
  @HttpCode(200)
  @Permissions("payment.record")
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  repoint(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(repointBankTransferClaimSchema)) body: RepointBankTransferClaimInput,
    @Ip() ip: string,
  ): Promise<RepointBankTransferClaimResultDto> {
    return this.staff.repoint(authCtx, id, body, { ipAddress: ip });
  }

  @Post(":id/reject")
  @HttpCode(200)
  @Permissions("payment.record")
  reject(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(rejectBankTransferClaimSchema)) body: RejectBankTransferClaimInput,
    @Ip() ip: string,
  ): Promise<StaffBankTransferClaimDto> {
    return this.staff.reject(authCtx, id, body, { ipAddress: ip });
  }

  @Post(":id/receipt/retry")
  @HttpCode(200)
  @Permissions("payment.record")
  retryReceipt(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
  ): Promise<{ receiptIssued: boolean; receiptNumber: string | null }> {
    return this.staff.retryReceipt(authCtx, id);
  }
}

// Staff issue and manage public payment links (docs/direct-bank-transfer-api.md §11).
@Controller("finance")
@UseGuards(AuthGuard, PermissionsGuard)
export class PublicPaymentLinksStaffController {
  constructor(private readonly links: PublicPaymentLinksService) {}

  @Post("invoices/:invoiceId/public-links")
  @HttpCode(201)
  @Permissions("payment.record")
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  create(
    @CurrentUser() authCtx: AuthContext,
    @Param("invoiceId") invoiceId: string,
    @Body(new ZodValidationPipe(createPublicPaymentLinkSchema)) body: CreatePublicPaymentLinkInput,
    @Ip() ip: string,
  ): Promise<PublicPaymentLinkCreatedDto> {
    return this.links.create(authCtx, invoiceId, body, { ipAddress: ip });
  }

  @Get("invoices/:invoiceId/public-links")
  @Permissions("payment.read")
  list(@CurrentUser() authCtx: AuthContext, @Param("invoiceId") invoiceId: string): Promise<PublicPaymentLinkDto[]> {
    return this.links.list(authCtx, invoiceId);
  }

  @Post("public-links/:linkId/revoke")
  @HttpCode(200)
  @Permissions("payment.record")
  revoke(@CurrentUser() authCtx: AuthContext, @Param("linkId") linkId: string, @Ip() ip: string): Promise<PublicPaymentLinkDto> {
    return this.links.revoke(authCtx, linkId, { ipAddress: ip });
  }
}
