import { Injectable } from "@nestjs/common";
import { withTenant } from "@school-kit/db";
import {
  ConflictError, ForbiddenError, NotFoundError,
  type AdjustHrPayrollLineInput, type ApproveHrPayrollRunInput,
  type CreateHrLoanInput, type CreateHrPayrollRunInput,
  type CreateHrSalaryStructureInput, type DecideHrPayrollRunInput,
  type HrEmployeePayProfileDto, type HrLoanDto, type HrMyPayslipDto,
  type HrPayeBand, type HrPayrollConfigDto, type HrPayrollExportDto,
  type HrPayrollLineAmount, type HrPayrollRunDto, type HrPayrollRunLineDto,
  type HrSalaryStructureDto, type MarkHrPayrollPaidInput,
  type UpdateHrPayrollConfigInput, type UpsertHrPayProfileInput,
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { verifyPassword } from "../../common/auth/password.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { schoolEntitlement } from "../../common/plans/entitlement.js";
import { hrLeaveWorkingDays } from "./hr.service.js";

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

// Starting defaults only. The school must confirm PAYE bands/rates, pension
// and NHF with its accountant/state IRS; every figure is editable in config
// and no payslip claims these are current law.
export const HR_PAYROLL_DEFAULT_BANDS: HrPayeBand[] = [
  { upToAnnualKobo: 30_000_000, rateBps: 700 },
  { upToAnnualKobo: 60_000_000, rateBps: 1100 },
  { upToAnnualKobo: 110_000_000, rateBps: 1500 },
  { upToAnnualKobo: 160_000_000, rateBps: 1900 },
  { upToAnnualKobo: 320_000_000, rateBps: 2100 },
  { upToAnnualKobo: null, rateBps: 2400 },
];
export const HR_PAYROLL_DEFAULTS_NOTE =
  "Starting defaults only — confirm PAYE bands, pension and NHF with your accountant or state IRS before approving a run. Every rate here is editable.";

export interface PayrollComponentInput {
  name: string; kind: "EARNING" | "DEDUCTION";
  calc: "FIXED_KOBO" | "PERCENT_BASIC" | "PERCENT_GROSS";
  amountKobo: number | null; rateBps: number | null;
  taxable: boolean; pensionable: boolean;
}
export interface PayrollComputeInput {
  basicKobo: number; components: PayrollComponentInput[];
  config: Omit<HrPayrollConfigDto, "defaultsNote">;
  unpaidLeaveDays: number; absentDays: number; lateDays: number;
  loanDueKobo: number; payableDays: number; workingDays: number;
  bonusKobo?: number; otherDeductionKobo?: number;
}
export interface PayrollComputeResult {
  basicKobo: number; earnings: HrPayrollLineAmount[]; deductions: HrPayrollLineAmount[];
  grossKobo: number; totalDeductionsKobo: number; netKobo: number;
  payeKobo: number; pensionEmployeeKobo: number; pensionEmployerKobo: number;
  nhfKobo: number; loanRepaymentKobo: number;
}

/** One computed run line, ready for the nested Prisma create. */
export interface HrPayrollLineCreate {
  schoolId: string; employeeId: string; employeeName: string;
  departmentName: string | null; basicKobo: number;
  // Inline object type (not the HrPayrollLineAmount interface) so the value
  // is assignable to Prisma's Json input for the earnings/deductions columns.
  earnings: { name: string; amountKobo: number }[];
  deductions: { name: string; amountKobo: number }[];
  grossKobo: number; totalDeductionsKobo: number; netKobo: number;
  payeKobo: number; pensionEmployeeKobo: number; pensionEmployerKobo: number;
  nhfKobo: number; loanRepaymentKobo: number; loanId: string | null;
  unpaidLeaveDays: number; absentDays: number; lateDays: number;
  payableDays: number; workingDays: number;
  bankName: string | null; bankCode: string | null;
  accountNumberSnapshot: string | null; accountNameSnapshot: string | null;
  varianceFlag: string | null;
}

const round = (n: number) => Math.round(n);

/** Monthly PAYE from annual bands: annualise taxable pay, apply bands, /12. */
export function computeMonthlyPayeKobo(monthlyTaxableKobo: number, bands: HrPayeBand[]): number {
  if (monthlyTaxableKobo <= 0) return 0;
  let remaining = monthlyTaxableKobo * 12;
  let lower = 0;
  let annualTax = 0;
  for (const band of bands) {
    if (remaining <= 0) break;
    const width = band.upToAnnualKobo === null ? remaining : Math.min(remaining, band.upToAnnualKobo - lower);
    if (width > 0) annualTax += (width * band.rateBps) / 10000;
    remaining -= Math.max(width, 0);
    if (band.upToAnnualKobo !== null) lower = band.upToAnnualKobo;
  }
  return round(annualTax / 12);
}

/** Pure payroll line computation. All money integer kobo; never negative net. */
export function computePayrollLine(input: PayrollComputeInput): PayrollComputeResult {
  const { config } = input;
  const factor = input.workingDays > 0 ? Math.min(input.payableDays, input.workingDays) / input.workingDays : 1;
  const basic = round(input.basicKobo * factor);
  const earnings: HrPayrollLineAmount[] = [{ name: "Basic salary", amountKobo: basic }];
  const deductions: HrPayrollLineAmount[] = [];
  let taxable = basic;
  let pensionable = basic;
  // Earnings first so PERCENT_GROSS has a gross to reference (basic+earnings).
  const earningComponents = input.components.filter((c) => c.kind === "EARNING");
  let grossSoFar = basic;
  for (const c of earningComponents) {
    const raw = c.calc === "FIXED_KOBO" ? (c.amountKobo ?? 0)
      : c.calc === "PERCENT_BASIC" ? (basic * (c.rateBps ?? 0)) / 10000
      : (grossSoFar * (c.rateBps ?? 0)) / 10000;
    const amount = round(raw * (c.calc === "FIXED_KOBO" ? factor : 1));
    if (amount !== 0) earnings.push({ name: c.name, amountKobo: amount });
    grossSoFar += amount;
    if (c.taxable) taxable += amount;
    if (c.pensionable) pensionable += amount;
  }
  const bonus = input.bonusKobo ?? 0;
  if (bonus > 0) { earnings.push({ name: "Bonus / arrears", amountKobo: bonus }); grossSoFar += bonus; taxable += bonus; }
  const gross = grossSoFar;

  const pensionEmployee = round((pensionable * config.pensionEmployeeBps) / 10000);
  const pensionEmployer = round((pensionable * config.pensionEmployerBps) / 10000);
  const nhf = round((basic * config.nhfBps) / 10000);
  const paye = config.payeEnabled
    ? computeMonthlyPayeKobo(Math.max(taxable - pensionEmployee - nhf, 0), config.payeBands) : 0;
  if (paye > 0) deductions.push({ name: "PAYE", amountKobo: paye });
  if (pensionEmployee > 0) deductions.push({ name: "Pension (employee)", amountKobo: pensionEmployee });
  if (nhf > 0) deductions.push({ name: "NHF", amountKobo: nhf });

  for (const c of input.components.filter((x) => x.kind === "DEDUCTION")) {
    const raw = c.calc === "FIXED_KOBO" ? (c.amountKobo ?? 0)
      : c.calc === "PERCENT_BASIC" ? (basic * (c.rateBps ?? 0)) / 10000
      : (gross * (c.rateBps ?? 0)) / 10000;
    const amount = round(raw);
    if (amount !== 0) deductions.push({ name: c.name, amountKobo: amount });
  }
  const dailyRate = config.workingDaysPerMonth > 0 ? input.basicKobo / config.workingDaysPerMonth : 0;
  const unpaidDeduction = round(dailyRate * input.unpaidLeaveDays);
  if (unpaidDeduction > 0) deductions.push({ name: `Unpaid leave (${input.unpaidLeaveDays} day${input.unpaidLeaveDays === 1 ? "" : "s"})`, amountKobo: unpaidDeduction });
  if (config.absenceDeductionEnabled && input.absentDays > 0) {
    const amount = round(dailyRate * input.absentDays);
    if (amount > 0) deductions.push({ name: `Absence (${input.absentDays} day${input.absentDays === 1 ? "" : "s"})`, amountKobo: amount });
  }
  if (config.lateDeductionKoboPerDay > 0 && input.lateDays > 0) {
    deductions.push({ name: `Late arrival (${input.lateDays} day${input.lateDays === 1 ? "" : "s"})`, amountKobo: config.lateDeductionKoboPerDay * input.lateDays });
  }
  const other = input.otherDeductionKobo ?? 0;
  if (other > 0) deductions.push({ name: "Other deduction", amountKobo: other });

  const beforeLoan = deductions.reduce((s, d) => s + d.amountKobo, 0);
  const loan = Math.max(0, Math.min(input.loanDueKobo, gross - beforeLoan));
  if (loan > 0) deductions.push({ name: "Loan / advance repayment", amountKobo: loan });
  const totalDeductions = Math.min(deductions.reduce((s, d) => s + d.amountKobo, 0), gross);
  return {
    basicKobo: basic, earnings, deductions, grossKobo: gross,
    totalDeductionsKobo: totalDeductions, netKobo: gross - totalDeductions,
    payeKobo: paye, pensionEmployeeKobo: pensionEmployee,
    pensionEmployerKobo: pensionEmployer, nhfKobo: nhf, loanRepaymentKobo: loan,
  };
}

export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`;
}

function periodBounds(period: string): { start: Date; end: Date } {
  const [y, m] = period.split("-").map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 0)) };
}

@Injectable()
export class HrPayrollService {
  constructor(private readonly switches: FeatureSwitchesService) {}

  private async assertEntitled(authCtx: AuthContext): Promise<void> {
    // Same entitlement as the rest of HR — paid plan OR pioneer-active OR
    // manual `hr` switch (common/plans/entitlement.ts), not a private copy.
    const entitlement = await schoolEntitlement(
      () =>
        withTenant(authCtx.schoolId, (db) =>
          db.school.findFirst({
            where: { id: authCtx.schoolId },
            select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true },
          }),
        ),
      this.switches,
      authCtx.schoolId,
      "hr",
    );
    if (entitlement.entitled) return;
    throw new ForbiddenError("HR_NOT_ENTITLED",
      "HR payroll is available on paid plans and for pioneer schools. Upgrade the school plan or ask the platform team to enable the pioneer HR grant.");
  }

  private async audit(db: TenantDb, authCtx: AuthContext, ip: string | undefined,
    action: string, entityId: string, metadata: Record<string, string | number | null>) {
    await db.auditLog.create({ data: {
      schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: ip ?? null,
      action, entityType: "hr_payroll", entityId, metadata,
    } });
  }

  private async configRow(db: TenantDb, schoolId: string) {
    const existing = await db.hrPayrollConfig.findFirst({ where: { schoolId } });
    if (existing) return existing;
    return db.hrPayrollConfig.create({ data: { schoolId, payeBands: HR_PAYROLL_DEFAULT_BANDS as never } });
  }

  private configDto(row: Awaited<ReturnType<HrPayrollService["configRow"]>>): HrPayrollConfigDto {
    return {
      payeEnabled: row.payeEnabled,
      payeBands: (row.payeBands as unknown as HrPayeBand[]) ?? HR_PAYROLL_DEFAULT_BANDS,
      pensionEmployeeBps: row.pensionEmployeeBps, pensionEmployerBps: row.pensionEmployerBps,
      nhfBps: row.nhfBps, absenceDeductionEnabled: row.absenceDeductionEnabled,
      lateDeductionKoboPerDay: row.lateDeductionKoboPerDay,
      workingDaysPerMonth: row.workingDaysPerMonth, defaultsNote: HR_PAYROLL_DEFAULTS_NOTE,
    };
  }

  async getConfig(authCtx: AuthContext): Promise<HrPayrollConfigDto> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => this.configDto(await this.configRow(db, authCtx.schoolId)));
  }

  async updateConfig(authCtx: AuthContext, input: UpdateHrPayrollConfigInput, ip?: string) {
    await this.assertEntitled(authCtx);
    // Statutory settings are an owner/admin decision; a bursar prepares runs
    // but does not change the rates those runs use (documented RBAC exception).
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await this.configRow(db, authCtx.schoolId);
      const updated = await db.hrPayrollConfig.update({ where: { id: row.id }, data: {
        ...(input.payeEnabled !== undefined ? { payeEnabled: input.payeEnabled } : {}),
        ...(input.payeBands ? { payeBands: input.payeBands as never } : {}),
        ...(input.pensionEmployeeBps !== undefined ? { pensionEmployeeBps: input.pensionEmployeeBps } : {}),
        ...(input.pensionEmployerBps !== undefined ? { pensionEmployerBps: input.pensionEmployerBps } : {}),
        ...(input.nhfBps !== undefined ? { nhfBps: input.nhfBps } : {}),
        ...(input.absenceDeductionEnabled !== undefined ? { absenceDeductionEnabled: input.absenceDeductionEnabled } : {}),
        ...(input.lateDeductionKoboPerDay !== undefined ? { lateDeductionKoboPerDay: input.lateDeductionKoboPerDay } : {}),
        ...(input.workingDaysPerMonth !== undefined ? { workingDaysPerMonth: input.workingDaysPerMonth } : {}),
      } });
      await this.audit(db, authCtx, ip, "hr.payroll.config.updated", row.id, {});
      return this.configDto(updated);
    });
  }

  async listStructures(authCtx: AuthContext): Promise<HrSalaryStructureDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrSalaryStructure.findMany({
        where: { schoolId: authCtx.schoolId }, orderBy: { name: "asc" },
        include: { components: { orderBy: { sortOrder: "asc" } } },
      });
      return rows.map((r) => ({
        id: r.id, name: r.name, isActive: r.isActive,
        components: r.components.map((c) => ({
          id: c.id, name: c.name, kind: c.kind as never, calc: c.calc as never,
          amountKobo: c.amountKobo, rateBps: c.rateBps, taxable: c.taxable,
          pensionable: c.pensionable, sortOrder: c.sortOrder,
        })),
      }));
    });
  }

  async createStructure(authCtx: AuthContext, input: CreateHrSalaryStructureInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.hrSalaryStructure.findFirst({
        where: { schoolId: authCtx.schoolId, name: input.name }, select: { id: true } });
      if (existing) throw new ConflictError("HR_STRUCTURE_EXISTS", "A salary structure with this name already exists");
      const row = await db.hrSalaryStructure.create({ data: {
        schoolId: authCtx.schoolId, name: input.name,
        components: { create: input.components.map((c, i) => ({
          schoolId: authCtx.schoolId, name: c.name, kind: c.kind, calc: c.calc,
          amountKobo: c.amountKobo ?? null, rateBps: c.rateBps ?? null,
          taxable: c.taxable ?? true, pensionable: c.pensionable ?? false, sortOrder: i,
        })) },
      }, include: { components: { orderBy: { sortOrder: "asc" } } } });
      await this.audit(db, authCtx, ip, "hr.payroll.structure.created", row.id, { name: row.name });
      return (await this.listStructures(authCtx)).find((s) => s.id === row.id)!;
    });
  }

  async listProfiles(authCtx: AuthContext): Promise<HrEmployeePayProfileDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const employees = await db.hrEmployee.findMany({
        where: { schoolId: authCtx.schoolId, status: { not: "EXITED" } },
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        include: { department: true, payProfile: { include: { structure: true } } },
      });
      return employees.map((e) => ({
        employeeId: e.id, employeeName: `${e.firstName} ${e.lastName}`,
        departmentName: e.department?.name ?? null,
        structureId: e.payProfile?.structureId ?? null,
        structureName: e.payProfile?.structure?.name ?? null,
        basicKobo: e.payProfile?.basicKobo ?? 0,
        bankName: e.payProfile?.bankName ?? null, bankCode: e.payProfile?.bankCode ?? null,
        accountNumberMasked: maskSecret(e.payProfile?.accountNumber),
        accountName: e.payProfile?.accountName ?? null,
        taxIdMasked: maskSecret(e.payProfile?.taxId),
        pensionRsaMasked: maskSecret(e.payProfile?.pensionRsa),
        pfaName: e.payProfile?.pfaName ?? null,
        effectiveFrom: e.payProfile?.effectiveFrom?.toISOString().slice(0, 10) ?? null,
      }));
    });
  }

  async upsertProfile(authCtx: AuthContext, employeeId: string, input: UpsertHrPayProfileInput, ip?: string) {
    await this.assertEntitled(authCtx);
    await withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({ where: { id: employeeId, schoolId: authCtx.schoolId } });
      if (!employee) throw new NotFoundError("Employee not found");
      if (input.structureId) {
        const structure = await db.hrSalaryStructure.findFirst({
          where: { id: input.structureId, schoolId: authCtx.schoolId }, select: { id: true } });
        if (!structure) throw new NotFoundError("Salary structure not found");
      }
      const data = {
        structureId: input.structureId ?? null, basicKobo: input.basicKobo,
        bankName: input.bankName ?? null, bankCode: input.bankCode ?? null,
        ...(input.accountNumber ? { accountNumber: input.accountNumber } : {}),
        accountName: input.accountName ?? null,
        ...(input.taxId ? { taxId: input.taxId } : {}),
        ...(input.pensionRsa ? { pensionRsa: input.pensionRsa } : {}),
        pfaName: input.pfaName ?? null,
        effectiveFrom: input.effectiveFrom ? new Date(`${input.effectiveFrom}T00:00:00Z`) : null,
      };
      const row = await db.hrEmployeePayProfile.upsert({
        where: { employeeId }, create: { schoolId: authCtx.schoolId, employeeId, ...data }, update: data,
      });
      await this.audit(db, authCtx, ip, "hr.payroll.profile.updated", row.id, {
        employeeId, basicKobo: input.basicKobo, accountLast4: input.accountNumber?.slice(-4) ?? null,
      });
    });
    return (await this.listProfiles(authCtx)).find((p) => p.employeeId === employeeId)!;
  }

  async listLoans(authCtx: AuthContext): Promise<HrLoanDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrLoan.findMany({
        where: { schoolId: authCtx.schoolId }, orderBy: { createdAt: "desc" },
        include: { employee: true },
      });
      return rows.map((r) => ({
        id: r.id, employeeId: r.employeeId,
        employeeName: `${r.employee.firstName} ${r.employee.lastName}`,
        principalKobo: r.principalKobo, monthlyRepaymentKobo: r.monthlyRepaymentKobo,
        balanceKobo: r.balanceKobo, status: r.status as never,
        startPeriod: r.startPeriod, note: r.note,
      }));
    });
  }

  async createLoan(authCtx: AuthContext, input: CreateHrLoanInput, ip?: string) {
    await this.assertEntitled(authCtx);
    const id = await withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({
        where: { id: input.employeeId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!employee) throw new NotFoundError("Employee not found");
      const row = await db.hrLoan.create({ data: {
        schoolId: authCtx.schoolId, employeeId: input.employeeId,
        principalKobo: input.principalKobo, monthlyRepaymentKobo: input.monthlyRepaymentKobo,
        balanceKobo: input.principalKobo, startPeriod: input.startPeriod, note: input.note ?? null,
      } });
      await this.audit(db, authCtx, ip, "hr.payroll.loan.created", row.id, {
        employeeId: input.employeeId, principalKobo: input.principalKobo,
      });
      return row.id;
    });
    return (await this.listLoans(authCtx)).find((l) => l.id === id)!;
  }

  private lineDto(line: {
    id: string; employeeId: string; employeeName: string; departmentName: string | null;
    basicKobo: number; earnings: unknown; deductions: unknown; grossKobo: number;
    totalDeductionsKobo: number; netKobo: number; payeKobo: number;
    pensionEmployeeKobo: number; pensionEmployerKobo: number; nhfKobo: number;
    loanRepaymentKobo: number; unpaidLeaveDays: number; absentDays: number; lateDays: number;
    payableDays: number; workingDays: number; bonusKobo: number; otherDeductionKobo: number;
    adjustmentNote: string | null; accountNumberSnapshot: string | null; bankName: string | null;
    varianceFlag: string | null;
  }): HrPayrollRunLineDto {
    const { accountNumberSnapshot, ...rest } = line;
    return {
      ...rest,
      earnings: (line.earnings as HrPayrollLineAmount[]) ?? [],
      deductions: (line.deductions as HrPayrollLineAmount[]) ?? [],
      accountNumberMasked: maskSecret(accountNumberSnapshot),
    };
  }

  private runDto(run: {
    id: string; period: string; status: string; supplementary: boolean; makerId: string;
    checkerId: string | null; approvedAt: Date | null; paidAt: Date | null;
    paymentNote: string | null; decisionNote: string | null; totalGrossKobo: number;
    totalDeductionsKobo: number; totalNetKobo: number; totalPayeKobo: number;
    totalPensionEmployeeKobo: number; totalPensionEmployerKobo: number;
    createdAt: Date; updatedAt: Date; lines: Parameters<HrPayrollService["lineDto"]>[0][];
  }): HrPayrollRunDto {
    return { ...run, status: run.status as never, lines: run.lines.map((l) => this.lineDto(l)) };
  }

  private async buildLines(db: TenantDb, authCtx: AuthContext, period: string) {
    const { start, end } = periodBounds(period);
    const config = this.configDto(await this.configRow(db, authCtx.schoolId));
    const employees = await db.hrEmployee.findMany({
      where: { schoolId: authCtx.schoolId, status: { in: ["ACTIVE", "ON_LEAVE", "PROBATION"] } },
      include: {
        department: true,
        payProfile: { include: { structure: { include: { components: { orderBy: { sortOrder: "asc" } } } } } },
      },
    });
    const previous = await db.hrPayrollRun.findFirst({
      where: { schoolId: authCtx.schoolId, status: { in: ["APPROVED", "PAID"] }, period: { lt: period } },
      orderBy: { period: "desc" }, include: { lines: true },
    });
    const prevNet = new Map((previous?.lines ?? []).map((l) => [l.employeeId, l.netKobo]));
    const workingDays = hrLeaveWorkingDays(start, end);
    const lines: HrPayrollLineCreate[] = [];
    for (const e of employees) {
      const profile = e.payProfile;
      if (!profile || profile.basicKobo <= 0) continue;
      const unpaid = await db.hrLeaveRequest.findMany({
        where: { schoolId: authCtx.schoolId, employeeId: e.id, status: "APPROVED",
          startDate: { lte: end }, endDate: { gte: start } },
        include: { leaveType: true },
      });
      let unpaidLeaveDays = 0;
      for (const r of unpaid) {
        if (r.leaveType.paid) continue;
        const s = r.startDate > start ? r.startDate : start;
        const en = r.endDate < end ? r.endDate : end;
        unpaidLeaveDays += hrLeaveWorkingDays(s, en);
      }
      let absentDays = 0; let lateDays = 0;
      if (e.userId) {
        const records = await db.staffAttendanceRecord.findMany({
          where: { schoolId: authCtx.schoolId, userId: e.userId, date: { gte: start, lte: end } },
          select: { status: true },
        });
        absentDays = records.filter((r) => r.status === "ABSENT").length;
        lateDays = records.filter((r) => r.status === "LATE").length;
      }
      const loan = await db.hrLoan.findFirst({
        where: { schoolId: authCtx.schoolId, employeeId: e.id, status: "ACTIVE",
          startPeriod: { lte: period }, balanceKobo: { gt: 0 } },
        orderBy: { createdAt: "asc" },
      });
      const payableStart = e.startDate > start ? e.startDate : start;
      const payableEnd = e.exitDate && e.exitDate < end ? e.exitDate : end;
      const payableDays = payableEnd >= payableStart ? hrLeaveWorkingDays(payableStart, payableEnd) : 0;
      const result = computePayrollLine({
        basicKobo: profile.basicKobo,
        components: (profile.structure?.components ?? []).map((c) => ({
          name: c.name, kind: c.kind as never, calc: c.calc as never,
          amountKobo: c.amountKobo, rateBps: c.rateBps, taxable: c.taxable, pensionable: c.pensionable,
        })),
        config, unpaidLeaveDays, absentDays, lateDays,
        loanDueKobo: loan ? Math.min(loan.balanceKobo, loan.monthlyRepaymentKobo) : 0,
        payableDays, workingDays,
      });
      const prev = prevNet.get(e.id);
      const varianceFlag = prev === undefined
        ? (previous ? "New in payroll" : null)
        : prev > 0 && Math.abs(result.netKobo - prev) / prev > 0.2
          ? `Net changed ${result.netKobo > prev ? "up" : "down"} more than 20% vs ${previous!.period}` : null;
      lines.push({
        schoolId: authCtx.schoolId, employeeId: e.id,
        employeeName: `${e.firstName} ${e.lastName}`, departmentName: e.department?.name ?? null,
        basicKobo: result.basicKobo, earnings: result.earnings,
        deductions: result.deductions, grossKobo: result.grossKobo,
        totalDeductionsKobo: result.totalDeductionsKobo, netKobo: result.netKobo,
        payeKobo: result.payeKobo, pensionEmployeeKobo: result.pensionEmployeeKobo,
        pensionEmployerKobo: result.pensionEmployerKobo, nhfKobo: result.nhfKobo,
        loanRepaymentKobo: result.loanRepaymentKobo, loanId: loan?.id ?? null,
        unpaidLeaveDays, absentDays, lateDays, payableDays, workingDays,
        bankName: profile.bankName, bankCode: profile.bankCode,
        accountNumberSnapshot: profile.accountNumber, accountNameSnapshot: profile.accountName,
        varianceFlag,
      });
    }
    return lines;
  }

  private totals(lines: { grossKobo: number; totalDeductionsKobo: number; netKobo: number; payeKobo: number; pensionEmployeeKobo: number; pensionEmployerKobo: number }[]) {
    return {
      totalGrossKobo: lines.reduce((s, l) => s + l.grossKobo, 0),
      totalDeductionsKobo: lines.reduce((s, l) => s + l.totalDeductionsKobo, 0),
      totalNetKobo: lines.reduce((s, l) => s + l.netKobo, 0),
      totalPayeKobo: lines.reduce((s, l) => s + l.payeKobo, 0),
      totalPensionEmployeeKobo: lines.reduce((s, l) => s + l.pensionEmployeeKobo, 0),
      totalPensionEmployerKobo: lines.reduce((s, l) => s + l.pensionEmployerKobo, 0),
    };
  }

  async createRun(authCtx: AuthContext, input: CreateHrPayrollRunInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      if (input.idempotencyKey) {
        const replay = await db.hrPayrollRun.findFirst({
          where: { schoolId: authCtx.schoolId, idempotencyKey: input.idempotencyKey },
          include: { lines: { orderBy: { employeeName: "asc" } } },
        });
        if (replay) return this.runDto(replay);
      }
      if (!input.supplementary) {
        const existing = await db.hrPayrollRun.findFirst({
          where: { schoolId: authCtx.schoolId, period: input.period, supplementary: false,
            status: { in: ["PENDING_APPROVAL", "APPROVED", "PAID"] } },
          select: { id: true },
        });
        if (existing) throw new ConflictError("HR_PAYROLL_RUN_EXISTS",
          "A payroll run for this period is already pending or approved. Use a supplementary run for corrections.");
      }
      const lines = await this.buildLines(db, authCtx, input.period);
      if (lines.length === 0) throw new ConflictError("HR_PAYROLL_NO_PROFILES",
        "No active employee has a pay profile with a basic salary yet. Set pay profiles first.");
      const run = await db.hrPayrollRun.create({
        data: {
          schoolId: authCtx.schoolId, period: input.period,
          supplementary: input.supplementary ?? false, makerId: authCtx.userId,
          idempotencyKey: input.idempotencyKey ?? null, ...this.totals(lines),
          lines: { create: lines },
        },
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      await this.audit(db, authCtx, ip, "hr.payroll.run.created", run.id, {
        period: input.period, lines: lines.length, totalNetKobo: run.totalNetKobo,
      });
      return this.runDto(run);
    });
  }

  async listRuns(authCtx: AuthContext): Promise<HrPayrollRunDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrPayrollRun.findMany({
        where: { schoolId: authCtx.schoolId }, orderBy: { createdAt: "desc" }, take: 50,
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      return rows.map((r) => this.runDto(r));
    });
  }

  private async runRow(db: TenantDb, authCtx: AuthContext, id: string) {
    const run = await db.hrPayrollRun.findFirst({
      where: { id, schoolId: authCtx.schoolId },
      include: { lines: { orderBy: { employeeName: "asc" } } },
    });
    if (!run) throw new NotFoundError("Payroll run not found");
    return run;
  }

  async getRun(authCtx: AuthContext, id: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => this.runDto(await this.runRow(db, authCtx, id)));
  }

  async regenerateRun(authCtx: AuthContext, id: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "DRAFT") throw new ConflictError("HR_PAYROLL_IMMUTABLE",
        "Only a draft run can be regenerated. Approved runs never change; use a supplementary run for corrections.");
      const lines = await this.buildLines(db, authCtx, run.period);
      await db.hrPayrollRunLine.deleteMany({ where: { runId: id, schoolId: authCtx.schoolId } });
      const updated = await db.hrPayrollRun.update({
        where: { id }, data: { ...this.totals(lines), lines: { create: lines } },
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      await this.audit(db, authCtx, ip, "hr.payroll.run.regenerated", id, { lines: lines.length });
      return this.runDto(updated);
    });
  }

  async adjustLine(authCtx: AuthContext, runId: string, lineId: string, input: AdjustHrPayrollLineInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, runId);
      if (run.status !== "DRAFT") throw new ConflictError("HR_PAYROLL_IMMUTABLE",
        "Only draft lines can be adjusted. Approved runs never change.");
      const line = run.lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundError("Payroll line not found");
      const bonus = input.bonusKobo ?? line.bonusKobo;
      const other = input.otherDeductionKobo ?? line.otherDeductionKobo;
      const gross = line.grossKobo - line.bonusKobo + bonus;
      const deductions = Math.min(line.totalDeductionsKobo - line.otherDeductionKobo + other, gross);
      await db.hrPayrollRunLine.update({ where: { id: lineId }, data: {
        bonusKobo: bonus, otherDeductionKobo: other, adjustmentNote: input.note,
        grossKobo: gross, totalDeductionsKobo: deductions, netKobo: gross - deductions,
      } });
      const fresh = await this.runRow(db, authCtx, runId);
      await db.hrPayrollRun.update({ where: { id: runId }, data: this.totals(fresh.lines) });
      await this.audit(db, authCtx, ip, "hr.payroll.line.adjusted", lineId, {
        runId, bonusKobo: bonus, otherDeductionKobo: other, note: input.note,
      });
      return this.runDto(await this.runRow(db, authCtx, runId));
    });
  }

  async submitRun(authCtx: AuthContext, id: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "DRAFT") throw new ConflictError("HR_PAYROLL_NOT_DRAFT", "Only a draft run can be submitted for approval");
      const updated = await db.hrPayrollRun.update({
        where: { id }, data: { status: "PENDING_APPROVAL", makerId: authCtx.userId },
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      await this.audit(db, authCtx, ip, "hr.payroll.run.submitted", id, { period: run.period, totalNetKobo: run.totalNetKobo });
      return this.runDto(updated);
    });
  }

  private async assertReauthenticated(authCtx: AuthContext, currentPassword?: string) {
    if (!currentPassword) throw new ForbiddenError("REAUTHENTICATION_REQUIRED",
      "Enter your password to approve a payroll run you prepared yourself");
    const user = await withTenant(authCtx.schoolId, (db) =>
      db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true } }));
    if (!user?.passwordHash || !(await verifyPassword(user.passwordHash, currentPassword))) {
      throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Password confirmation failed");
    }
  }

  async approveRun(authCtx: AuthContext, id: string, input: ApproveHrPayrollRunInput, ip?: string) {
    await this.assertEntitled(authCtx);
    // Checker is owner/admin. A bursar maker therefore always needs an
    // owner/admin checker; a solo owner/admin who prepared the run may
    // self-approve only with password + explicit confirmation (no trap
    // where nobody can approve), flagged in audit. Documented RBAC exception.
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    const run = await withTenant(authCtx.schoolId, (db) => this.runRow(db, authCtx, id));
    if (run.status !== "PENDING_APPROVAL") throw new ConflictError("HR_PAYROLL_NOT_PENDING",
      "Only a run pending approval can be approved");
    const selfApproval = run.makerId === authCtx.userId;
    if (selfApproval) await this.assertReauthenticated(authCtx, input.currentPassword);
    return withTenant(authCtx.schoolId, async (db) => {
      const claimed = await db.hrPayrollRun.updateMany({
        where: { id, schoolId: authCtx.schoolId, status: "PENDING_APPROVAL" },
        data: { status: "APPROVED", checkerId: authCtx.userId, approvedAt: new Date(),
          decisionNote: input.note ?? null },
      });
      if (claimed.count !== 1) throw new ConflictError("HR_PAYROLL_NOT_PENDING",
        "This run was already decided. Refresh to see its current state.");
      // Loan balances move exactly once, on the approval transition above.
      for (const line of run.lines) {
        if (!line.loanId || line.loanRepaymentKobo <= 0) continue;
        const loan = await db.hrLoan.findFirst({ where: { id: line.loanId, schoolId: authCtx.schoolId } });
        if (!loan) continue;
        const balance = Math.max(loan.balanceKobo - line.loanRepaymentKobo, 0);
        await db.hrLoan.update({ where: { id: loan.id }, data: {
          balanceKobo: balance, status: balance === 0 ? "SETTLED" : "ACTIVE",
        } });
      }
      await this.audit(db, authCtx, ip, "hr.payroll.run.approved", id, {
        period: run.period, totalNetKobo: run.totalNetKobo,
        selfApproval: selfApproval ? "yes" : "no", makerId: run.makerId,
      });
      return this.runDto(await this.runRow(db, authCtx, id));
    });
  }

  async rejectRun(authCtx: AuthContext, id: string, input: DecideHrPayrollRunInput, ip?: string) {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "PENDING_APPROVAL") throw new ConflictError("HR_PAYROLL_NOT_PENDING",
        "Only a run pending approval can be sent back");
      const updated = await db.hrPayrollRun.update({
        where: { id }, data: { status: "DRAFT", decisionNote: input.note, checkerId: authCtx.userId },
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      await this.audit(db, authCtx, ip, "hr.payroll.run.rejected", id, { note: input.note });
      return this.runDto(updated);
    });
  }

  async markPaid(authCtx: AuthContext, id: string, input: MarkHrPayrollPaidInput, ip?: string) {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "APPROVED") throw new ConflictError("HR_PAYROLL_NOT_APPROVED",
        "Only an approved run can be marked paid, after payment evidence is recorded");
      const updated = await db.hrPayrollRun.update({
        where: { id }, data: { status: "PAID", paidAt: new Date(), paymentNote: input.paymentNote },
        include: { lines: { orderBy: { employeeName: "asc" } } },
      });
      await this.audit(db, authCtx, ip, "hr.payroll.run.paid", id, { paymentNote: input.paymentNote });
      return this.runDto(updated);
    });
  }

  private csvCell(value: string | number): string {
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  }

  async exportBankFile(authCtx: AuthContext, id: string, format: string, ip?: string): Promise<HrPayrollExportDto> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "APPROVED" && run.status !== "PAID") throw new ConflictError(
        "HR_PAYROLL_NOT_APPROVED", "Bank files export only from an approved run");
      const missing = run.lines.filter((l) => !l.accountNumberSnapshot);
      if (missing.length > 0) throw new ConflictError("HR_PAYROLL_BANK_MISSING",
        `${missing.length} employee(s) have no bank account on their pay profile: ${missing.map((l) => l.employeeName).join(", ")}`);
      const kobo = format === "kobo";
      const header = kobo
        ? "account_name,account_number,bank_code,amount_kobo,narration"
        : "account_name,account_number,bank_code,bank_name,amount_naira,narration";
      const rows = run.lines.map((l) => [
        l.accountNameSnapshot ?? l.employeeName, l.accountNumberSnapshot ?? "",
        l.bankCode ?? "", ...(kobo ? [] : [l.bankName ?? ""]),
        kobo ? l.netKobo : (l.netKobo / 100).toFixed(2), `Salary ${run.period}`,
      ].map((v) => this.csvCell(v)).join(","));
      await this.audit(db, authCtx, ip, "hr.payroll.bank_file.exported", id, {
        format: kobo ? "kobo" : "generic", lines: run.lines.length, totalNetKobo: run.totalNetKobo,
      });
      return { filename: `payroll-bank-${run.period}.csv`, contentType: "text/csv",
        csv: [header, ...rows].join("\n") };
    });
  }

  async exportRemittance(authCtx: AuthContext, id: string, ip?: string): Promise<HrPayrollExportDto> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const run = await this.runRow(db, authCtx, id);
      if (run.status !== "APPROVED" && run.status !== "PAID") throw new ConflictError(
        "HR_PAYROLL_NOT_APPROVED", "Remittance summaries export only from an approved run");
      const profiles = await db.hrEmployeePayProfile.findMany({
        where: { schoolId: authCtx.schoolId, employeeId: { in: run.lines.map((l) => l.employeeId) } },
        select: { employeeId: true, taxId: true, pensionRsa: true, pfaName: true },
      });
      const byEmployee = new Map(profiles.map((p) => [p.employeeId, p]));
      const header = "employee,department,tax_id,paye_naira,pension_rsa,pfa,pension_employee_naira,pension_employer_naira,nhf_naira";
      const rows = run.lines.map((l) => {
        const p = byEmployee.get(l.employeeId);
        return [l.employeeName, l.departmentName ?? "", p?.taxId ?? "",
          (l.payeKobo / 100).toFixed(2), p?.pensionRsa ?? "", p?.pfaName ?? "",
          (l.pensionEmployeeKobo / 100).toFixed(2), (l.pensionEmployerKobo / 100).toFixed(2),
          (l.nhfKobo / 100).toFixed(2)].map((v) => this.csvCell(v)).join(",");
      });
      const total = ["TOTAL", "", "", (run.totalPayeKobo / 100).toFixed(2), "", "",
        (run.totalPensionEmployeeKobo / 100).toFixed(2),
        (run.totalPensionEmployerKobo / 100).toFixed(2),
        (run.lines.reduce((s, l) => s + l.nhfKobo, 0) / 100).toFixed(2)]
        .map((v) => this.csvCell(v)).join(",");
      await this.audit(db, authCtx, ip, "hr.payroll.remittance.exported", id, {
        totalPayeKobo: run.totalPayeKobo,
        totalPensionKobo: run.totalPensionEmployeeKobo + run.totalPensionEmployerKobo,
      });
      return { filename: `payroll-remittance-${run.period}.csv`, contentType: "text/csv",
        csv: [header, ...rows, total].join("\n") };
    });
  }

  async myPayslips(authCtx: AuthContext): Promise<HrMyPayslipDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({
        where: { schoolId: authCtx.schoolId, userId: authCtx.userId }, select: { id: true } });
      if (!employee) return [];
      const lines = await db.hrPayrollRunLine.findMany({
        where: { schoolId: authCtx.schoolId, employeeId: employee.id,
          run: { status: { in: ["APPROVED", "PAID"] } } },
        include: { run: true }, orderBy: { createdAt: "desc" }, take: 24,
      });
      return lines.map((l) => ({
        runId: l.runId, period: l.run.period, status: l.run.status as never,
        employeeName: l.employeeName, basicKobo: l.basicKobo,
        earnings: (l.earnings as unknown as HrPayrollLineAmount[]) ?? [],
        deductions: (l.deductions as unknown as HrPayrollLineAmount[]) ?? [],
        grossKobo: l.grossKobo, totalDeductionsKobo: l.totalDeductionsKobo,
        netKobo: l.netKobo, approvedAt: l.run.approvedAt,
      }));
    });
  }
}
