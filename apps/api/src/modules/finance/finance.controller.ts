import { Body, Controller, Get, HttpCode, Ip, Param, ParseUUIDPipe, Post, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  financeDashboardQuerySchema,
  collectionByLevelQuerySchema,
  listDebtorsSchema,
  revenueTrajectoryQuerySchema,
  sendRemindersSchema,
  studentFeeRiskQuerySchema,
  type DebtorDto,
  type FeeRiskDto,
  type FinanceDashboardDto,
  type FinanceDashboardQuery,
  type CollectionByLevelDto,
  type CollectionByLevelQuery,
  type ListDebtorsInput,
  type RevenueTrajectoryDto,
  type RevenueTrajectoryQuery,
  type SendRemindersInput,
  type SendRemindersResult,
  type StudentFeeRiskQuery,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { FinanceOption } from "../../common/auth/finance-visibility.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { ReminderCampaignsService } from "../reminder-campaigns/reminder-campaigns.service.js";
import { FinanceService } from "./finance.service.js";

@Controller("finance")
@UseGuards(AuthGuard, PermissionsGuard)
export class FinanceController {
  constructor(
    private readonly service: FinanceService,
    private readonly reminderCampaigns: ReminderCampaignsService,
  ) {}

  // ─── GET /finance/debtors?termId= ────────────────────────────────────────

  @Get("debtors")
  @Permissions("finance.debtors.read")
  @FinanceOption("debtors")
  async listDebtors(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listDebtorsSchema)) query: ListDebtorsInput,
  ): Promise<DebtorDto[]> {
    return this.service.listDebtors(authCtx, query.termId);
  }

  // ─── GET /finance/students/:studentId/fee-risk?termId= ───────────────────
  //
  // Phase 9 / CP10.2 — the same people who read the debtor list (owner,
  // admin, bursar). Never a family surface.

  @Get("students/:studentId/fee-risk")
  @Permissions("finance.debtors.read")
  @FinanceOption("debtors")
  async getStudentFeeRisk(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId", new ParseUUIDPipe()) studentId: string,
    @Query(new ZodValidationPipe(studentFeeRiskQuerySchema)) query: StudentFeeRiskQuery,
  ): Promise<FeeRiskDto | null> {
    return this.service.getStudentFeeRisk(authCtx, studentId, query.termId);
  }

  // ─── POST /finance/debtors/remind ────────────────────────────────────────
  //
  // Queues, never sends inline (2026-12-18): planned sends are journalled as
  // an origin=LEGACY_REMIND reminder campaign and delivered by the campaign
  // worker (claim-before-send; UNKNOWN is never auto-retried). The result
  // reports queued counts and skip reasons, not delivery. Not behind the
  // reminder-campaigns switch, which gates the reviewed flow only.
  // docs/modules/reminder-campaigns.md

  @Post("debtors/remind")
  @HttpCode(200)
  @Permissions("finance.debtors.remind")
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async sendReminders(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(sendRemindersSchema)) dto: SendRemindersInput,
    @Ip() ip: string,
  ): Promise<SendRemindersResult> {
    return this.reminderCampaigns.queueLegacyReminders(authCtx, dto, ip);
  }

  // ─── GET /finance/dashboard?termId= ───────────────────────────────────────

  @Get("dashboard")
  @Permissions("finance.dashboard.read")
  @FinanceOption("dashboard_summary")
  async getDashboard(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(financeDashboardQuerySchema)) query: FinanceDashboardQuery,
  ): Promise<FinanceDashboardDto> {
    return this.service.getDashboard(authCtx, query.termId);
  }

  // ─── GET /finance/revenue-trajectory?termId= ──────────────────────
  //
  // A separate endpoint rather than a wider FinanceDashboardDto: the KPI load
  // should not pay for a per-week scan it never renders, and the two are
  // independently changeable. Reuses finance.dashboard.read — no new
  // permission constant. See docs/modules/revenue-trajectory.md D5.

  @Get("revenue-trajectory")
  @Permissions("finance.dashboard.read")
  @FinanceOption("dashboard_summary")
  async getRevenueTrajectory(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(revenueTrajectoryQuerySchema)) query: RevenueTrajectoryQuery,
  ): Promise<RevenueTrajectoryDto> {
    return this.service.getRevenueTrajectory(authCtx, query.termId);
  }

  // ─── GET /finance/collection-by-level?termId= ───────────────────
  //
  // Separate from GET /finance/dashboard on purpose — that DTO's key set is
  // pinned by finance.mobile-cp3.spec.ts because staff mobile consumes it.
  // See CollectionByLevelDto for the full reasoning.

  @Get("collection-by-level")
  @Permissions("finance.dashboard.read")
  @FinanceOption("dashboard_summary")
  async getCollectionByLevel(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(collectionByLevelQuerySchema)) query: CollectionByLevelQuery,
  ): Promise<CollectionByLevelDto> {
    return this.service.getCollectionByLevel(authCtx, query.termId);
  }
}
