import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post, Put, Query, UseGuards } from "@nestjs/common";
import {
  AdjustHrPayrollLineSchema, ApproveHrPayrollRunSchema, CreateHrLoanSchema,
  CreateHrPayrollRunSchema, CreateHrSalaryStructureSchema, DecideHrPayrollRunSchema,
  MarkHrPayrollPaidSchema, UpdateHrPayrollConfigSchema, UpsertHrPayProfileSchema,
  type AdjustHrPayrollLineInput, type ApproveHrPayrollRunInput, type CreateHrLoanInput,
  type CreateHrPayrollRunInput, type CreateHrSalaryStructureInput,
  type DecideHrPayrollRunInput, type MarkHrPayrollPaidInput,
  type UpdateHrPayrollConfigInput, type UpsertHrPayProfileInput,
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { HrPayrollService } from "./hr-payroll.service.js";

// HR Phase 3 connected payroll. Reuses the existing payroll permissions:
// payroll.read/process = owner/admin/bursar (deputies and leadership hold
// none of these, so no pay data reaches them); payroll.transfer =
// owner/admin only and gates the bank file with full account numbers.
// Entitlement (paid/pioneer) is checked server-side in the service.
@Controller("hr/payroll")
@UseGuards(AuthGuard, PermissionsGuard)
export class HrPayrollController {
  constructor(private readonly service: HrPayrollService) {}

  @Get("config") @Permissions("payroll.read")
  getConfig(@CurrentUser() authCtx: AuthContext) { return this.service.getConfig(authCtx); }

  @Put("config") @Permissions("payroll.process")
  updateConfig(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpdateHrPayrollConfigSchema)) input: UpdateHrPayrollConfigInput,
    @Ip() ip: string) { return this.service.updateConfig(authCtx, input, ip); }

  @Get("structures") @Permissions("payroll.read")
  listStructures(@CurrentUser() authCtx: AuthContext) { return this.service.listStructures(authCtx); }

  @Post("structures") @HttpCode(201) @Permissions("payroll.process")
  createStructure(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrSalaryStructureSchema)) input: CreateHrSalaryStructureInput,
    @Ip() ip: string) { return this.service.createStructure(authCtx, input, ip); }

  @Get("profiles") @Permissions("payroll.process")
  listProfiles(@CurrentUser() authCtx: AuthContext) { return this.service.listProfiles(authCtx); }

  @Put("profiles/:employeeId") @Permissions("payroll.process")
  upsertProfile(@Param("employeeId") employeeId: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpsertHrPayProfileSchema)) input: UpsertHrPayProfileInput,
    @Ip() ip: string) { return this.service.upsertProfile(authCtx, employeeId, input, ip); }

  @Get("loans") @Permissions("payroll.read")
  listLoans(@CurrentUser() authCtx: AuthContext) { return this.service.listLoans(authCtx); }

  @Post("loans") @HttpCode(201) @Permissions("payroll.process")
  createLoan(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrLoanSchema)) input: CreateHrLoanInput,
    @Ip() ip: string) { return this.service.createLoan(authCtx, input, ip); }

  @Get("runs") @Permissions("payroll.read")
  listRuns(@CurrentUser() authCtx: AuthContext) { return this.service.listRuns(authCtx); }

  @Post("runs") @HttpCode(201) @Permissions("payroll.process")
  createRun(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrPayrollRunSchema)) input: CreateHrPayrollRunInput,
    @Ip() ip: string) { return this.service.createRun(authCtx, input, ip); }

  @Get("runs/:id") @Permissions("payroll.read")
  getRun(@Param("id") id: string, @CurrentUser() authCtx: AuthContext) {
    return this.service.getRun(authCtx, id);
  }

  @Post("runs/:id/regenerate") @Permissions("payroll.process")
  regenerateRun(@Param("id") id: string, @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.regenerateRun(authCtx, id, ip);
  }

  @Patch("runs/:id/lines/:lineId") @Permissions("payroll.process")
  adjustLine(@Param("id") id: string, @Param("lineId") lineId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(AdjustHrPayrollLineSchema)) input: AdjustHrPayrollLineInput,
    @Ip() ip: string) { return this.service.adjustLine(authCtx, id, lineId, input, ip); }

  @Post("runs/:id/submit") @Permissions("payroll.process")
  submitRun(@Param("id") id: string, @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.submitRun(authCtx, id, ip);
  }

  @Post("runs/:id/approve") @Permissions("payroll.process")
  approveRun(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(ApproveHrPayrollRunSchema)) input: ApproveHrPayrollRunInput,
    @Ip() ip: string) { return this.service.approveRun(authCtx, id, input, ip); }

  @Post("runs/:id/reject") @Permissions("payroll.process")
  rejectRun(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(DecideHrPayrollRunSchema)) input: DecideHrPayrollRunInput,
    @Ip() ip: string) { return this.service.rejectRun(authCtx, id, input, ip); }

  @Post("runs/:id/mark-paid") @Permissions("payroll.process")
  markPaid(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(MarkHrPayrollPaidSchema)) input: MarkHrPayrollPaidInput,
    @Ip() ip: string) { return this.service.markPaid(authCtx, id, input, ip); }

  @Get("runs/:id/export/bank") @Permissions("payroll.transfer")
  exportBankFile(@Param("id") id: string, @Query("format") format: string | undefined,
    @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.exportBankFile(authCtx, id, format ?? "generic", ip);
  }

  @Get("runs/:id/export/remittance") @Permissions("payroll.read")
  exportRemittance(@Param("id") id: string, @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.exportRemittance(authCtx, id, ip);
  }

  // Own payslips only: any staff role may read theirs; the service scopes to
  // the caller's HR profile and approved/paid runs. hr.leave.request is the
  // every-staff-role grant used as the gate.
  @Get("my-payslips") @Permissions("hr.leave.request")
  myPayslips(@CurrentUser() authCtx: AuthContext) { return this.service.myPayslips(authCtx); }
}
