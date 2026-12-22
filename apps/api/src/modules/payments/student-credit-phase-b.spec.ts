import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { StudentChargeService } from "../finance/student-charge.service.js";
import { InvoiceGenerationService } from "../invoices/invoice-generation.service.js";
import { AuthService } from "../auth/auth.service.js";
import { PaymentPlanService } from "./payment-plan.service.js";
import { PaymentsService } from "./payments.service.js";
import { RefundsService } from "./refunds.service.js";
import { StudentCreditService } from "./student-credit.service.js";

// Student credit Phase B (docs/modules/student-credit.md) — integration
// against real Postgres: the excess hooks, refund-after-apply, auto-apply
// on issue and the ledger's append-only trigger. Fictional schools only.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  return `+23482${String(phoneCounter).padStart(2, "0")}${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`;
}

describe("Student credit Phase B (integration)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const schoolIds = new Set<string>();
  const features = new FeatureSwitchesService({ get: () => undefined } as never);
  const plan = new PaymentPlanService();
  const credit = new StudentCreditService(features, plan);
  const payments = new PaymentsService(
    {} as never, {} as never, plan, undefined, undefined, undefined, credit,
  );

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.update({ where: { id }, data: { deletionStartedAt: new Date() } }).catch(() => undefined);
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  async function makeSchool(suffix: string, creditOn: boolean) {
    const signed = await auth.signupOwner(
      {
        schoolName: `Credit ${suffix} ${runId}`,
        schoolSlug: `credit-${suffix}-${runId}`,
        ownerFirstName: "Admin", ownerLastName: "Owner",
        ownerEmail: `credit-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Fictional-Test-123!",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "test" },
    );
    schoolIds.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: {
        status: "ACTIVE", onboardingStep: 5,
        ...(creditOn ? { featureSwitches: { "student-credit": true } } : {}),
      },
    });
    return { schoolId: signed.school.id, ownerId: signed.user.id };
  }

  async function makeInvoice(
    schoolId: string, ownerId: string,
    opts: { totalDue: number; status?: string; dueDate?: Date | null; studentId?: string; termId?: string; yearId?: string; sequence?: number },
  ) {
    return withTenant(schoolId, async (db) => {
      const yearId = opts.yearId ?? (await db.academicYear.create({
        data: {
          schoolId, label: `2025/2026-cr-${runId}-${Math.random().toString(36).slice(2, 6)}`,
          startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31"),
        }, select: { id: true },
      })).id;
      const termId = opts.termId ?? (await db.term.create({
        data: {
          schoolId, academicYearId: yearId, sequence: 1, name: "First Term",
          startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15"),
        }, select: { id: true },
      })).id;
      const studentId = opts.studentId ?? (await db.student.create({
        data: {
          schoolId, admissionNumber: `ADM-CR-${runId}-${Math.random().toString(36).slice(2, 6)}`,
          firstName: "Test", lastName: "Student",
          dateOfBirth: new Date("2010-01-01"), gender: "MALE",
        }, select: { id: true },
      })).id;
      const invoice = await db.invoice.create({
        data: {
          schoolId, studentId, termId, academicYearId: yearId,
          status: (opts.status ?? "ISSUED") as never, items: [], sequence: opts.sequence ?? 0,
          totalAmount: opts.totalDue, totalDiscount: 0, totalDue: opts.totalDue,
          totalPaid: 0, dueDate: opts.dueDate ?? null,
          issuedAt: new Date(), issuedBy: ownerId,
        }, select: { id: true },
      });
      return { invoiceId: invoice.id, studentId, termId, yearId };
    });
  }

  const ctx = (schoolId: string, userId: string) => ({ sessionId: "sess", userId, schoolId });

  it("manual overpayment: rejected flag-off, held as credit flag-on with confirmCredit", async () => {
    const off = await makeSchool("manual-off", false);
    const offInv = await makeInvoice(off.schoolId, off.ownerId, { totalDue: 100_000 });
    await expect(payments.recordManual(ctx(off.schoolId, off.ownerId), {
      invoiceId: offInv.invoiceId, amount: 150_000, method: "CASH",
      paidAt: new Date().toISOString(), confirmCredit: true,
    }, { ipAddress: null })).rejects.toMatchObject({ code: "STUDENT_CREDIT_DISABLED" });

    const on = await makeSchool("manual-on", true);
    const inv = await makeInvoice(on.schoolId, on.ownerId, { totalDue: 100_000 });
    await expect(payments.recordManual(ctx(on.schoolId, on.ownerId), {
      invoiceId: inv.invoiceId, amount: 150_000, method: "CASH",
      paidAt: new Date().toISOString(),
    }, { ipAddress: null })).rejects.toMatchObject({ code: "PAYMENT_WOULD_EXCEED_BALANCE" });

    const result = await payments.recordManual(ctx(on.schoolId, on.ownerId), {
      invoiceId: inv.invoiceId, amount: 150_000, method: "CASH",
      paidAt: new Date().toISOString(), confirmCredit: true,
    }, { ipAddress: null });
    expect(result).toMatchObject({ allocatedKobo: 100_000, unappliedKobo: 0, creditGrantedKobo: 50_000 });
    const state = await withTenant(on.schoolId, async (db) => ({
      balance: await credit.balance(db, on.schoolId, inv.studentId),
      invoice: await db.invoice.findUniqueOrThrow({ where: { id: inv.invoiceId }, select: { totalPaid: true, status: true } }),
      exceptions: await db.paystackPaymentException.count({ where: { schoolId: on.schoolId } }),
    }));
    expect(state.balance).toBe(50_000);
    expect(state.invoice).toEqual({ totalPaid: 100_000, status: "PAID" });
    expect(state.exceptions).toBe(0);
  });

  it("bank transfer surplus: credit and no exception flag-on; unapplied + OPEN flag-off", async () => {
    const on = await makeSchool("bank-on", true);
    const inv = await makeInvoice(on.schoolId, on.ownerId, { totalDue: 100_000 });
    const posted = await withTenant(on.schoolId, (db) => payments.postVerifiedBankTransfer(db, {
      schoolId: on.schoolId, invoiceId: inv.invoiceId, installmentId: null,
      amount: 130_000, reference: "TRF-CREDIT-1", paidAt: new Date(),
      recordedBy: on.ownerId, idempotencyKey: `btc-credit-${runId}`,
      claimId: "fictional-claim", confirmUnapplied: true, ipAddress: null,
    }));
    expect(posted).toMatchObject({ allocated: 100_000, unapplied: 0, creditGrantedKobo: 30_000 });
    const onState = await withTenant(on.schoolId, async (db) => ({
      balance: await credit.balance(db, on.schoolId, inv.studentId),
      exceptions: await db.paystackPaymentException.count({ where: { schoolId: on.schoolId } }),
    }));
    expect(onState).toEqual({ balance: 30_000, exceptions: 0 });

    const off = await makeSchool("bank-off", false);
    const offInv = await makeInvoice(off.schoolId, off.ownerId, { totalDue: 100_000 });
    const offPosted = await withTenant(off.schoolId, (db) => payments.postVerifiedBankTransfer(db, {
      schoolId: off.schoolId, invoiceId: offInv.invoiceId, installmentId: null,
      amount: 130_000, reference: "TRF-CREDIT-2", paidAt: new Date(),
      recordedBy: off.ownerId, idempotencyKey: `btc-credit-off-${runId}`,
      claimId: "fictional-claim", confirmUnapplied: true, ipAddress: null,
    }));
    expect(offPosted).toMatchObject({ allocated: 100_000, unapplied: 30_000, creditGrantedKobo: 0 });
    const exceptions = await withTenant(off.schoolId, (db) =>
      db.paystackPaymentException.findMany({ where: { schoolId: off.schoolId } }));
    expect(exceptions).toHaveLength(1);
    expect(exceptions[0]).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 30_000 });
  });

  it("refund after grant + apply reverses credit before reversing the payment", async () => {
    const on = await makeSchool("refund", true);
    const first = await makeInvoice(on.schoolId, on.ownerId, { totalDue: 100_000 });
    const second = await makeInvoice(on.schoolId, on.ownerId, {
      totalDue: 80_000, studentId: first.studentId, termId: first.termId, yearId: first.yearId, sequence: 1,
    });
    const paid = await payments.recordManual(ctx(on.schoolId, on.ownerId), {
      invoiceId: first.invoiceId, amount: 150_000, method: "CASH",
      paidAt: new Date().toISOString(), confirmCredit: true,
    }, { ipAddress: null });
    await withTenant(on.schoolId, (db) => credit.applyToInvoice(db, {
      schoolId: on.schoolId, actorUserId: on.ownerId, studentId: first.studentId,
      invoiceId: second.invoiceId, amountKobo: 50_000, reference: `apply-refund-${runId}`,
    }));

    const refunds = new RefundsService({} as never, plan, undefined, credit);
    const refund = await refunds.create(ctx(on.schoolId, on.ownerId), {
      paymentId: paid.id, amount: 150_000, reason: "Parent paid twice",
    } as never);
    expect(refund.status).toBe("PROCESSED");
    const state = await withTenant(on.schoolId, async (db) => ({
      balance: await credit.balance(db, on.schoolId, first.studentId),
      payment: await db.payment.findUniqueOrThrow({ where: { id: paid.id }, select: { status: true } }),
      first: await db.invoice.findUniqueOrThrow({ where: { id: first.invoiceId }, select: { totalPaid: true, status: true } }),
      second: await db.invoice.findUniqueOrThrow({ where: { id: second.invoiceId }, select: { totalPaid: true, status: true } }),
      kinds: (await db.studentCreditEntry.findMany({
        where: { schoolId: on.schoolId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { kind: true },
      })).map((e) => e.kind),
    }));
    expect(state.balance).toBe(0);
    expect(state.payment.status).toBe("REVERSED");
    expect(state.first).toEqual({ totalPaid: 0, status: "REFUNDED" });
    expect(state.second).toEqual({ totalPaid: 0, status: "ISSUED" });
    expect(state.kinds).toEqual(["GRANT", "APPLY", "REVERSE_APPLY", "REVERSE_GRANT"]);
  });

  it("auto-apply OLDEST_ARREARS_FIRST on supplementary issue; ledger is append-only", async () => {
    const on = await makeSchool("auto", true);
    const arrears = await makeInvoice(on.schoolId, on.ownerId, {
      totalDue: 60_000, status: "OVERDUE", dueDate: new Date("2025-10-01"),
    });
    await withTenant(on.schoolId, async (db) => {
      await credit.setAutoApply(db, {
        schoolId: on.schoolId, actorUserId: on.ownerId, autoApply: "OLDEST_ARREARS_FIRST",
      });
      await credit.manualGrant(db, {
        schoolId: on.schoolId, actorUserId: on.ownerId, studentId: arrears.studentId,
        amountKobo: 90_000, reference: `manual-auto-${runId}`, reason: "Overpayment from last term",
      });
    });
    const charge = await withTenant(on.schoolId, (db) => db.studentCharge.create({
      data: {
        schoolId: on.schoolId, studentId: arrears.studentId, termId: arrears.termId,
        kind: "OTHER" as never, description: "Excursion", amount: 50_000, createdBy: on.ownerId,
      }, select: { id: true },
    }));
    const invoices = new InvoiceGenerationService(undefined, new StudentChargeService(), undefined, credit);
    const issued = await withTenant(on.schoolId, (db) => invoices.issueChargesInvoiceInTransaction(
      db,
      { schoolId: on.schoolId, userId: on.ownerId, ipAddress: null },
      {
        studentId: arrears.studentId, termId: arrears.termId, academicYearId: arrears.yearId,
        classArmId: null, dueDate: new Date("2027-01-15"),
        charges: [{ id: charge.id, kind: "OTHER" as never, description: "Excursion", amount: 50_000 }],
      },
    ));
    const state = await withTenant(on.schoolId, async (db) => ({
      balance: await credit.balance(db, on.schoolId, arrears.studentId),
      arrears: await db.invoice.findUniqueOrThrow({ where: { id: arrears.invoiceId }, select: { totalPaid: true, status: true } }),
      issued: await db.invoice.findUniqueOrThrow({ where: { id: issued.id }, select: { totalPaid: true, status: true } }),
      entry: await db.studentCreditEntry.findFirstOrThrow({ where: { schoolId: on.schoolId, kind: "MANUAL_GRANT" } }),
    }));
    expect(state.arrears).toEqual({ totalPaid: 60_000, status: "PAID" });
    expect(state.issued).toEqual({ totalPaid: 30_000, status: "PARTIALLY_PAID" });
    expect(state.balance).toBe(0);

    // Append-only: the runtime role cannot update or delete a ledger row.
    await expect(withTenant(on.schoolId, (db) => db.studentCreditEntry.update({
      where: { id: state.entry.id }, data: { amountKobo: 1 },
    }))).rejects.toThrow();
    await expect(withTenant(on.schoolId, (db) => db.studentCreditEntry.delete({
      where: { id: state.entry.id },
    }))).rejects.toThrow();
  });
});
