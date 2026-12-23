import { Body, Controller, Get, HttpCode, Ip, Param, Patch, Post, UseGuards } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  adjustStudentCreditSchema,
  applyStudentCreditSchema,
  grantStudentCreditSchema,
  manualStudentCreditSchema,
  reverseStudentCreditSchema,
  studentCreditConfigSchema,
  wrongAccountStudentCreditSchema,
  type AdjustStudentCreditInput,
  type ApplyStudentCreditInput,
  type ApplyStudentCreditResultDto,
  type GrantStudentCreditInput,
  type ManualStudentCreditInput,
  type ReverseStudentCreditInput,
  type StudentCreditBalanceDto,
  type StudentCreditConfigDto,
  type StudentCreditConfigInput,
  type StudentCreditEntryDto,
  type StudentCreditMutationDto,
  type WrongAccountStudentCreditInput,
  type WrongAccountStudentCreditResultDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import {
  assertStudentCreditAdjustAllowed,
  FinanceOption,
  studentCreditAdjustState,
} from "../../common/auth/finance-visibility.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { assertUserActiveAndHasOneOf, getActiveUserRoleKeys } from "../../common/auth/role-check.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { StudentCreditService, type StudentCreditEntryRow } from "./student-credit.service.js";

// Student credit balances (docs/modules/student-credit.md). Permission
// matrix, least access:
//   read balance/ledger/config  payment.read + finance "payments" visibility
//   grant from unapplied, apply payment.record (owner/admin/bursar)
//   manual grant/adjust, refund-out, reversal, wrong-account, auto-apply
//                               student-credit.adjust (owner/admin/bursar by
//                               default, Voclain 2026-12-23) AND not switched
//                               off for the bursar role/person in Settings →
//                               Finance visibility (re-checked here); other
//                               roles only where an admin enabled the
//                               student_credit finance option for them
//   wallet on/off + payment preference
//                               owner/admin role only (re-fetched here);
//                               bursar can read the config but not change it
// The school toggle (off by default) gates new grants/applies inside the
// service, under the platform kill switch; reads, reversals and refund-out
// work with it off so credit is never stranded.
@Controller("student-credit")
@UseGuards(AuthGuard, PermissionsGuard)
export class StudentCreditController {
  constructor(private readonly credit: StudentCreditService) {}

  @Get("config")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async getConfig(@CurrentUser() authCtx: AuthContext): Promise<StudentCreditConfigDto> {
    const [canAdjust, roleKeys] = await Promise.all([
      studentCreditAdjustState(authCtx).then((state) => state === "allowed"),
      getActiveUserRoleKeys(authCtx),
    ]);
    return withTenant(authCtx.schoolId, async (db) => ({
      ...(await this.credit.config(db, authCtx.schoolId)),
      canAdjust,
      canConfigureWallet: roleKeys.some((key) => key === "owner" || key === "admin"),
      hasCreditEntries: await this.credit.hasCreditEntries(db, authCtx.schoolId),
    }));
  }

  @Patch("config")
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async setConfig(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(studentCreditConfigSchema)) dto: StudentCreditConfigInput,
    @Ip() ip: string,
  ): Promise<StudentCreditConfigDto> {
    const walletSettings = dto.enabled !== undefined || dto.paymentPreference !== undefined;
    const roleKeys = await getActiveUserRoleKeys(authCtx);
    if (walletSettings) {
      // Least access: only the school's owner/admin decides whether the
      // wallet exists and how parents are presented payment choices. A
      // bursar (or a finance-visibility grant) cannot widen this.
      await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    } else {
      await assertStudentCreditAdjustAllowed(authCtx);
    }
    const result = await withTenant(authCtx.schoolId, async (db) => ({
      ...(await this.credit.setConfig(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        enabled: dto.enabled, paymentPreference: dto.paymentPreference, autoApply: dto.autoApply,
      })),
      canAdjust: true,
      canConfigureWallet: roleKeys.some((key) => key === "owner" || key === "admin"),
      hasCreditEntries: await this.credit.hasCreditEntries(db, authCtx.schoolId),
    }));
    this.credit.invalidateConfigCache(authCtx.schoolId);
    return result;
  }

  @Get("students/:studentId")
  @Permissions("payment.read")
  @FinanceOption("payments")
  async balance(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
  ): Promise<StudentCreditBalanceDto> {
    const canAdjust = (await studentCreditAdjustState(authCtx)) === "allowed";
    return withTenant(authCtx.schoolId, async (db) => {
      const [balanceKobo, entries, config] = await Promise.all([
        this.credit.balance(db, authCtx.schoolId, studentId),
        this.credit.listEntries(db, authCtx.schoolId, studentId),
        this.credit.config(db, authCtx.schoolId),
      ]);
      return { studentId, balanceKobo, enabled: config.enabled, autoApply: config.autoApply, canAdjust, entries: entries.map(toDto) };
    });
  }

  @Post("students/:studentId/grant")
  @HttpCode(201)
  @Permissions("payment.record")
  @FinanceOption("record_payment")
  async grant(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(grantStudentCreditSchema)) dto: GrantStudentCreditInput,
    @Ip() ip: string,
  ): Promise<StudentCreditMutationDto> {
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.grantFromUnapplied(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        studentId, paymentId: dto.paymentId, amountKobo: dto.amountKobo,
        reference: dto.reference, reason: dto.reason,
      }),
    );
    return { entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed };
  }

  @Post("students/:studentId/apply")
  @HttpCode(201)
  @Permissions("payment.record")
  @FinanceOption("record_payment")
  async apply(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(applyStudentCreditSchema)) dto: ApplyStudentCreditInput,
    @Ip() ip: string,
  ): Promise<ApplyStudentCreditResultDto> {
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.applyToInvoice(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        studentId, invoiceId: dto.invoiceId, amountKobo: dto.amountKobo,
        reference: dto.reference, reason: dto.reason,
      }),
    );
    return {
      entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed,
      appliedKobo: result.appliedKobo, invoiceTotalPaid: result.invoiceTotalPaid,
      invoiceStatus: result.invoiceStatus,
    };
  }

  @Post("students/:studentId/manual-grant")
  @HttpCode(201)
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async manualGrant(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(manualStudentCreditSchema)) dto: ManualStudentCreditInput,
    @Ip() ip: string,
  ): Promise<StudentCreditMutationDto> {
    await assertStudentCreditAdjustAllowed(authCtx);
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.manualGrant(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        studentId, amountKobo: dto.amountKobo, reference: dto.reference, reason: dto.reason,
      }),
    );
    return { entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed };
  }

  @Post("students/:studentId/adjust")
  @HttpCode(201)
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async adjust(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(adjustStudentCreditSchema)) dto: AdjustStudentCreditInput,
    @Ip() ip: string,
  ): Promise<StudentCreditMutationDto> {
    await assertStudentCreditAdjustAllowed(authCtx);
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.manualAdjust(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        studentId, amountKobo: dto.amountKobo, reference: dto.reference, reason: dto.reason,
      }),
    );
    return { entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed };
  }

  @Post("students/:studentId/refund-out")
  @HttpCode(201)
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async refundOut(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(manualStudentCreditSchema)) dto: ManualStudentCreditInput,
    @Ip() ip: string,
  ): Promise<StudentCreditMutationDto> {
    await assertStudentCreditAdjustAllowed(authCtx);
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.refundOut(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        studentId, amountKobo: dto.amountKobo, reference: dto.reference, reason: dto.reason,
      }),
    );
    return { entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed };
  }

  @Post("entries/:entryId/reverse")
  @HttpCode(201)
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async reverse(
    @CurrentUser() authCtx: AuthContext,
    @Param("entryId") entryId: string,
    @Body(new ZodValidationPipe(reverseStudentCreditSchema)) dto: ReverseStudentCreditInput,
    @Ip() ip: string,
  ): Promise<StudentCreditMutationDto> {
    await assertStudentCreditAdjustAllowed(authCtx);
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.reverseEntry(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        entryId, reference: dto.reference, reason: dto.reason,
      }),
    );
    return { entry: toDto(result.entry), balanceKobo: result.balanceKobo, replayed: result.replayed };
  }

  @Post("wrong-account")
  @HttpCode(201)
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  async wrongAccount(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(wrongAccountStudentCreditSchema)) dto: WrongAccountStudentCreditInput,
    @Ip() ip: string,
  ): Promise<WrongAccountStudentCreditResultDto> {
    // The authoriser is the signed-in caller (owner/admin/bursar unless
    // switched off in finance visibility), never a client-supplied id.
    await assertStudentCreditAdjustAllowed(authCtx);
    const result = await withTenant(authCtx.schoolId, (db) =>
      this.credit.reallocateWrongAccount(db, {
        schoolId: authCtx.schoolId, actorUserId: authCtx.userId, ipAddress: ip,
        sourceStudentId: dto.sourceStudentId, targetStudentId: dto.targetStudentId,
        amountKobo: dto.amountKobo, reference: dto.reference,
        sourcePaymentId: dto.sourcePaymentId,
        authorisation: { authorisedBy: authCtx.userId, reason: dto.reason, evidenceNote: dto.evidenceNote },
      }),
    );
    return {
      outEntry: toDto(result.outEntry), inEntry: toDto(result.inEntry),
      grantEntry: result.grantEntry ? toDto(result.grantEntry) : null,
      sourceBalanceKobo: result.sourceBalanceKobo, targetBalanceKobo: result.targetBalanceKobo,
      replayed: result.replayed,
    };
  }
}

function toDto(entry: StudentCreditEntryRow): StudentCreditEntryDto {
  return {
    id: entry.id, studentId: entry.studentId, kind: entry.kind, amountKobo: entry.amountKobo,
    sourcePaymentId: entry.sourcePaymentId, sourceInvoiceId: entry.sourceInvoiceId,
    targetInvoiceId: entry.targetInvoiceId, reversesEntryId: entry.reversesEntryId,
    reference: entry.reference, reason: entry.reason, createdBy: entry.createdBy,
    createdAt: entry.createdAt,
  };
}
