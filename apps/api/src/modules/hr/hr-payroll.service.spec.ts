/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: null as any, roles: ["owner"] as string[] }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: any) => fn(holder.db),
}));
vi.mock("../../common/auth/role-check.js", () => ({
  assertUserActiveAndHasOneOf: async (_ctx: any, allowed: string[]) => {
    if (!holder.roles.some((r) => allowed.includes(r))) throw new Error("forbidden role");
  },
}));
vi.mock("../../common/auth/password.js", () => ({
  verifyPassword: async (_hash: string, plain: string) => plain === "correct-password",
}));

import {
  HrPayrollService, computeMonthlyPayeKobo, computePayrollLine, maskSecret,
  HR_PAYROLL_DEFAULT_BANDS,
} from "./hr-payroll.service.js";

const config = {
  payeEnabled: true, payeBands: HR_PAYROLL_DEFAULT_BANDS,
  pensionEmployeeBps: 800, pensionEmployerBps: 1000, nhfBps: 0,
  absenceDeductionEnabled: false, lateDeductionKoboPerDay: 0, workingDaysPerMonth: 22,
};

describe("computePayrollLine", () => {
  it("computes basic + housing, PAYE and pension in kobo", () => {
    const r = computePayrollLine({
      basicKobo: 20_000_000, // ₦200,000
      components: [{ name: "Housing", kind: "EARNING", calc: "PERCENT_BASIC",
        amountKobo: null, rateBps: 2500, taxable: true, pensionable: true }],
      config, unpaidLeaveDays: 0, absentDays: 0, lateDays: 0,
      loanDueKobo: 0, payableDays: 22, workingDays: 22,
    });
    expect(r.grossKobo).toBe(25_000_000);
    expect(r.pensionEmployeeKobo).toBe(2_000_000); // 8% of ₦250,000
    expect(r.pensionEmployerKobo).toBe(2_500_000);
    expect(r.payeKobo).toBeGreaterThan(0);
    expect(r.netKobo).toBe(r.grossKobo - r.totalDeductionsKobo);
  });

  it("pro-rates a mid-month joiner and deducts unpaid leave", () => {
    const r = computePayrollLine({
      basicKobo: 22_000_000, components: [], config,
      unpaidLeaveDays: 2, absentDays: 3, lateDays: 0, loanDueKobo: 0,
      payableDays: 11, workingDays: 22,
    });
    expect(r.basicKobo).toBe(11_000_000);
    // Absence deduction is off by default; unpaid leave is 2/22 of basic.
    expect(r.deductions.some((d) => d.name.startsWith("Absence"))).toBe(false);
    expect(r.deductions.find((d) => d.name.startsWith("Unpaid leave"))?.amountKobo).toBe(2_000_000);
  });

  it("caps loan repayment so net never goes negative", () => {
    const r = computePayrollLine({
      basicKobo: 5_000_000, components: [], config,
      unpaidLeaveDays: 0, absentDays: 0, lateDays: 0,
      loanDueKobo: 999_000_000, payableDays: 22, workingDays: 22,
    });
    expect(r.netKobo).toBeGreaterThanOrEqual(0);
    expect(r.loanRepaymentKobo).toBeLessThanOrEqual(r.grossKobo);
  });

  it("PAYE bands are configurable and zero when disabled", () => {
    expect(computeMonthlyPayeKobo(0, HR_PAYROLL_DEFAULT_BANDS)).toBe(0);
    const flat = computeMonthlyPayeKobo(10_000_000, [{ upToAnnualKobo: null, rateBps: 1000 }]);
    expect(flat).toBe(1_000_000);
    const r = computePayrollLine({
      basicKobo: 10_000_000, components: [], config: { ...config, payeEnabled: false },
      unpaidLeaveDays: 0, absentDays: 0, lateDays: 0, loanDueKobo: 0,
      payableDays: 22, workingDays: 22,
    });
    expect(r.payeKobo).toBe(0);
  });

  it("masks bank/tax/pension secrets to last 4", () => {
    expect(maskSecret("0123456789")).toBe("••••6789");
    expect(maskSecret(null)).toBeNull();
  });
});

function makeDb() {
  const audits: any[] = [];
  const run: any = {
    id: "run-1", schoolId: "school-1", period: "2026-12", status: "PENDING_APPROVAL",
    supplementary: false, makerId: "bursar-1", checkerId: null, approvedAt: null,
    paidAt: null, paymentNote: null, decisionNote: null, idempotencyKey: null,
    totalGrossKobo: 10_000_000, totalDeductionsKobo: 1_000_000, totalNetKobo: 9_000_000,
    totalPayeKobo: 0, totalPensionEmployeeKobo: 0, totalPensionEmployerKobo: 0,
    createdAt: new Date(), updatedAt: new Date(),
    lines: [{ id: "line-1", employeeId: "emp-1", employeeName: "Adaeze Okafor",
      departmentName: null, basicKobo: 10_000_000, earnings: [], deductions: [],
      grossKobo: 10_000_000, totalDeductionsKobo: 1_000_000, netKobo: 9_000_000,
      payeKobo: 0, pensionEmployeeKobo: 0, pensionEmployerKobo: 0, nhfKobo: 0,
      loanRepaymentKobo: 500_000, loanId: "loan-1", unpaidLeaveDays: 0, absentDays: 0,
      lateDays: 0, payableDays: 22, workingDays: 22, bonusKobo: 0, otherDeductionKobo: 0,
      adjustmentNote: null, bankName: "GTBank", bankCode: "058",
      accountNumberSnapshot: "0123456789", accountNameSnapshot: "Adaeze Okafor", varianceFlag: null }],
  };
  const loan: any = { id: "loan-1", schoolId: "school-1", balanceKobo: 500_000, status: "ACTIVE" };
  const db: any = {
    school: { findFirst: vi.fn(async () => ({ plan: "STARTER" })) },
    user: { findUnique: vi.fn(async () => ({ passwordHash: "hash" })) },
    auditLog: { create: vi.fn(async ({ data }: any) => { audits.push(data); return data; }) },
    hrPayrollRun: {
      findFirst: vi.fn(async () => run),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (run.status !== where.status) return { count: 0 };
        Object.assign(run, data); return { count: 1 };
      }),
      update: vi.fn(async ({ data }: any) => Object.assign(run, data)),
    },
    hrLoan: {
      findFirst: vi.fn(async () => loan),
      update: vi.fn(async ({ data }: any) => Object.assign(loan, data)),
    },
  };
  holder.db = db;
  return { run, loan, audits };
}

const owner = { sessionId: "s", userId: "owner-1", schoolId: "school-1" };
const service = () => new HrPayrollService({ isOn: async () => false } as any);

describe("HrPayrollService maker-checker", () => {
  it("owner checker approves a bursar-made run and settles the loan once", async () => {
    holder.roles = ["owner"];
    const { run, loan, audits } = makeDb();
    const dto = await service().approveRun(owner as any, "run-1", { confirmed: true });
    expect(dto.status).toBe("APPROVED");
    expect(dto.lines[0].accountNumberMasked).toBe("••••6789");
    expect(loan.balanceKobo).toBe(0);
    expect(loan.status).toBe("SETTLED");
    expect(audits.some((a) => a.action === "hr.payroll.run.approved")).toBe(true);
    // Second approval is refused: approved runs are immutable.
    await expect(service().approveRun(owner as any, "run-1", { confirmed: true }))
      .rejects.toThrow(/pending approval/);
    expect(run.status).toBe("APPROVED");
  });

  it("solo owner self-approval needs password + confirmation", async () => {
    holder.roles = ["owner"];
    const { run } = makeDb();
    run.makerId = "owner-1";
    await expect(service().approveRun(owner as any, "run-1", { confirmed: true }))
      .rejects.toThrow(/password/);
    await expect(service().approveRun(owner as any, "run-1",
      { confirmed: true, currentPassword: "wrong" })).rejects.toThrow(/Password/);
    const dto = await service().approveRun(owner as any, "run-1",
      { confirmed: true, currentPassword: "correct-password" });
    expect(dto.status).toBe("APPROVED");
  });

  it("bursar cannot approve (checker gate)", async () => {
    holder.roles = ["bursar"];
    makeDb();
    await expect(service().approveRun(
      { sessionId: "s", userId: "bursar-1", schoolId: "school-1" } as any,
      "run-1", { confirmed: true })).rejects.toThrow(/forbidden/);
  });
});
