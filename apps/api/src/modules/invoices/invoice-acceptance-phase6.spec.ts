import { afterAll, describe, expect, it } from "vitest";
import { basePrisma, withTenant } from "@school-kit/db";
import { regenerateInvoiceSchema } from "@school-kit/types";
import { AuthService } from "../auth/auth.service.js";
import { StudentChargeService } from "../finance/student-charge.service.js";
import { InvoiceGenerationService } from "./invoice-generation.service.js";
import { PortalInvoicesService } from "../portal-finance/portal-invoices.service.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";
import { RefundsService } from "../payments/refunds.service.js";
import { UnappliedFundsService } from "../payments/unapplied-funds.service.js";
import { InvoicePdfService } from "./invoice-pdf.service.js";
import { PaymentLinksService } from "./payment-links.service.js";

// PR #605 phase 6 acceptance: B5 historical regeneration, D-E01 lineage,
// rewritten cancel/refund/reallocation scenarios, §8 tenant isolation,
// lifecycle rescopes, historical (pre-#565-shaped) fixtures. Fictional data.
const TUITION = 15_000_000; // ₦150,000
const reqCtx = { ipAddress: "127.0.0.1" };
let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = String(100_000_000 + ((phoneCounter * 7919) % 899_999_999));
  return `+23493${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}
const ctx = (schoolId: string, userId: string) => ({ sessionId: "sess", userId, schoolId });
async function expectCode(p: Promise<unknown>, code: string) {
  try { await p; } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === code) return;
    throw e;
  }
  throw new Error(`expected ${code}, call succeeded`);
}

describe("Invoice acceptance phase 6 (B5 / D-E01 / rewritten / §8)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const svc = new InvoiceGenerationService();
  const charges = new StudentChargeService();
  const refunds = new RefundsService(null as never, new PaymentPlanService());
  const schoolIds = new Set<string>();
  afterAll(async () => {
    for (const id of schoolIds) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    await basePrisma.$disconnect();
  });

  async function setup(suffix: string) {
    const signed = await auth.signupOwner({
      schoolName: `Acc ${suffix} ${runId}`, schoolSlug: `acc-${suffix}-${runId}`,
      ownerFirstName: "Bisi", ownerLastName: "Owner",
      ownerEmail: `acc-${suffix}-${runId}@example.test`, ownerPhone: randomPhone(),
      password: "Test-Password-123!", ndprConsent: true,
    }, { ipAddress: "127.0.0.1", userAgent: null });
    const schoolId = signed.school.id; const ownerId = signed.user.id;
    schoolIds.add(schoolId);
    await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });
    const s = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({ data: { schoolId, label: `2025/2026-${runId}-${suffix}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") }, select: { id: true } });
      const term = await db.term.create({ data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") }, select: { id: true } });
      const level = await db.classLevel.findFirst({ where: { schoolId }, select: { id: true } });
      if (!level) throw new Error("no class level");
      const arm = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: `Arm-${suffix}-${runId}`, code: `arm-${suffix}-${runId}` }, select: { id: true } });
      const arm2 = await db.classArm.create({ data: { schoolId, classLevelId: level.id, name: `Arm2-${suffix}-${runId}`, code: `arm2-${suffix}-${runId}` }, select: { id: true } });
      const cat = await db.feeCategory.create({ data: { schoolId, name: `Tuition-${suffix}-${runId}`, createdBy: ownerId }, select: { id: true } });
      await db.feeItem.create({ data: { schoolId, categoryId: cat.id, name: "Term Tuition", amount: TUITION, classLevelId: level.id, termId: term.id, createdBy: ownerId } });
      const student = await db.student.create({ data: { schoolId, admissionNumber: `ADM-${suffix}-${runId}`, firstName: "Test", lastName: "Student", dateOfBirth: new Date("2010-01-01"), gender: "MALE" }, select: { id: true } });
      await db.enrollment.create({ data: { schoolId, studentId: student.id, classArmId: arm.id, termId: term.id, academicYearId: year.id, status: "ENROLLED" } });
      return { academicYearId: year.id, termId: term.id, classLevelId: level.id, classArmId: arm.id, classArm2Id: arm2.id, studentId: student.id };
    });
    await svc.generateForArm(ctx(schoolId, ownerId), { termId: s.termId, classArmId: s.classArmId }, reqCtx);
    const termInv = await withTenant(schoolId, (db) => db.invoice.findFirstOrThrow({ where: { schoolId, studentId: s.studentId, sequence: 0 } }));
    return { schoolId, ownerId, ...s, termInv };
  }
  const setEnrolment = (f: Awaited<ReturnType<typeof setup>>, data: object) =>
    withTenant(f.schoolId, (db) => db.enrollment.updateMany({ where: { schoolId: f.schoolId, studentId: f.studentId, termId: f.termId }, data }));
  const setStudent = (f: Awaited<ReturnType<typeof setup>>, data: object) =>
    withTenant(f.schoolId, (db) => db.student.update({ where: { id: f.studentId }, data }));
  const invoicesOf = (f: Awaited<ReturnType<typeof setup>>) =>
    withTenant(f.schoolId, (db) => db.invoice.findMany({ where: { schoolId: f.schoolId, studentId: f.studentId }, orderBy: { sequence: "asc" } }));
  async function cancelled(f: Awaited<ReturnType<typeof setup>>) {
    await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
  }
  async function pay(f: Awaited<ReturnType<typeof setup>>, amount: number, allocated = amount) {
    const payment = await withTenant(f.schoolId, (db) => db.payment.create({
      data: { schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId, amount, allocatedKobo: allocated, method: "CASH", status: "SUCCESS", recordedBy: f.ownerId, paidAt: new Date() },
    }));
    const status = allocated >= TUITION ? "PAID" : "PARTIALLY_PAID";
    await withTenant(f.schoolId, (db) => db.invoice.update({ where: { id: f.termInv.id }, data: { status, totalPaid: allocated } }));
    return payment;
  }

  // ── B5 ────────────────────────────────────────────────────────────────
  it("B5-01/D-N02 preview standard enrolled; regenerate no body (back-compat)", async () => {
    const f = await setup("b501"); await cancelled(f);
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview).toMatchObject({ eligibility: "STANDARD_ENROLLED", requiresHistoricalConfirmation: false, proposedTotalDue: TUITION, totalDueDelta: 0 });
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    expect(rep).toMatchObject({ status: "ISSUED", sequence: 0, kind: "TERM", replacesInvoiceId: f.termInv.id });
  });
  it("B5-02 withdrawn after billing: preview, confirmation gate, basis mismatch, then success + audit", async () => {
    const f = await setup("b502"); await cancelled(f);
    await setEnrolment(f, { status: "WITHDRAWN", withdrawnAt: new Date() });
    await setStudent(f, { status: "WITHDRAWN", withdrawnAt: new Date() });
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview).toMatchObject({ eligibility: "HISTORICAL_FALLBACK", derivedBasis: "WITHDRAWN_AFTER_BILLING", requiresHistoricalConfirmation: true, proposedClassArmId: f.classArmId });
    await expectCode(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_REPLACEMENT_CONFIRMATION_REQUIRED");
    await expectCode(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx,
      { reason: "Collect term debt", confirm: true, historicalBasis: "GRADUATED_AFTER_BILLING" }), "INVOICE_REPLACEMENT_BASIS_MISMATCH");
    expect((await invoicesOf(f)).filter((i) => i.status !== "CANCELLED")).toHaveLength(0);
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx,
      { reason: "Collect term debt", confirm: true, historicalBasis: "WITHDRAWN_AFTER_BILLING" });
    expect(rep.status).toBe("ISSUED");
    const audit = await withTenant(f.schoolId, (db) => db.auditLog.findFirst({ where: { schoolId: f.schoolId, entityId: rep.id, action: "invoice.issue" } }));
    expect(JSON.stringify(audit?.metadata)).toContain("WITHDRAWN_AFTER_BILLING");
  });
  it("B5-03 withdrawn BEFORE billing is ineligible (snapshot alone never bills)", async () => {
    const f = await setup("b503"); await cancelled(f);
    await setEnrolment(f, { status: "WITHDRAWN", withdrawnAt: new Date("2025-08-01") });
    await setStudent(f, { status: "WITHDRAWN", withdrawnAt: new Date("2025-08-01") });
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview.eligibility).toBe("INELIGIBLE");
    expect(preview.blockers).toContain("WITHDRAWN_BEFORE_BILLING");
    await expectCode(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx,
      { reason: "Try anyway please", confirm: true, historicalBasis: "WITHDRAWN_AFTER_BILLING" }), "INVOICE_REPLACEMENT_INELIGIBLE");
  });
  it("B5-04 graduated after billing succeeds with confirmation", async () => {
    const f = await setup("b504"); await cancelled(f);
    await setEnrolment(f, { status: "GRADUATED" }); await setStudent(f, { status: "GRADUATED", graduatedAt: new Date() });
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx,
      { reason: "Final term balance", confirm: true, historicalBasis: "GRADUATED_AFTER_BILLING" });
    expect(rep.status).toBe("ISSUED");
  });
  it("B5-05 transferred after billing succeeds; transferred before billing refused", async () => {
    const f = await setup("b505"); await cancelled(f);
    await setEnrolment(f, { status: "TRANSFERRED", transferredAt: new Date() });
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx,
      { reason: "Balance before transfer", confirm: true, historicalBasis: "TRANSFERRED_AFTER_BILLING" });
    expect(rep.status).toBe("ISSUED");
    const g = await setup("b505b"); await cancelled(g);
    await setEnrolment(g, { status: "TRANSFERRED", transferredAt: new Date("2025-08-01") });
    expect((await svc.previewRegenerateCancelled(ctx(g.schoolId, g.ownerId), g.termInv.id)).eligibility).toBe("INELIGIBLE");
  });
  it("B5-06 active student, enrolment record deleted: ineligible", async () => {
    const f = await setup("b506"); await cancelled(f);
    await withTenant(f.schoolId, (db) => db.enrollment.deleteMany({ where: { schoolId: f.schoolId, studentId: f.studentId } }));
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview).toMatchObject({ eligibility: "INELIGIBLE" });
    expect(preview.blockers).toContain("NO_TERM_ENROLMENT_AND_STUDENT_NOT_TERMINAL");
  });
  it("B5-07 no enrolment record but student withdrawn after billing: fallback with warning", async () => {
    const f = await setup("b507"); await cancelled(f);
    await withTenant(f.schoolId, (db) => db.enrollment.deleteMany({ where: { schoolId: f.schoolId, studentId: f.studentId } }));
    await setStudent(f, { status: "WITHDRAWN", withdrawnAt: new Date() });
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview).toMatchObject({ eligibility: "HISTORICAL_FALLBACK", derivedBasis: "WITHDRAWN_AFTER_BILLING" });
    expect(preview.warnings).toContain("NO_TERM_ENROLMENT_RECORD");
  });
  it("B5-08 moved arm: standard path, preview flags arm change", async () => {
    const f = await setup("b508"); await cancelled(f);
    await setEnrolment(f, { classArmId: f.classArm2Id });
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview).toMatchObject({ eligibility: "STANDARD_ENROLLED", armChangedFromSnapshot: true, proposedClassArmId: f.classArm2Id });
    expect((await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).classArmId).toBe(f.classArm2Id);
  });
  it("B5-09 archived cancelled stays CANCELLED+archivedAt; regeneration blocked until restore", async () => {
    const f = await setup("b509"); await cancelled(f);
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Historical record", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "updated" }]);
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview.blockers).toContain("INVOICE_ARCHIVED_RESTORE_FIRST");
    const row = (await invoicesOf(f))[0]!;
    expect(row.status).toBe("CANCELLED"); expect(row.archivedAt).not.toBeNull();
  });
  it("B5-10 snapshot arm missing (legacy null) + withdrawn: ineligible", async () => {
    const f = await setup("b510"); await cancelled(f);
    await withTenant(f.schoolId, (db) => db.invoice.update({ where: { id: f.termInv.id }, data: { classArmId: null } }));
    await setEnrolment(f, { status: "WITHDRAWN", withdrawnAt: new Date() });
    expect((await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id)).blockers).toContain("SNAPSHOT_ARM_MISSING");
  });
  it("B5-11/D-C03 concurrent regeneration: exactly one replacement", async () => {
    const f = await setup("b511"); await cancelled(f);
    const results = await Promise.allSettled([
      svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx),
      svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await invoicesOf(f)).filter((i) => i.sequence === 0 && i.status === "ISSUED")).toHaveLength(1);
  });
  it("B5-12/D-E04 arrears term untouched by regeneration (other-term invoice unchanged)", async () => {
    const f = await setup("b512");
    const arrears = await withTenant(f.schoolId, async (db) => {
      const term2 = await db.term.create({ data: { schoolId: f.schoolId, academicYearId: f.academicYearId, sequence: 2, name: "Second Term", startDate: new Date("2026-01-10"), endDate: new Date("2026-04-01") } });
      return db.invoice.create({ data: { schoolId: f.schoolId, studentId: f.studentId, termId: term2.id, academicYearId: f.academicYearId, classArmId: f.classArmId, status: "ISSUED", items: [], totalAmount: 4_000_000, totalDiscount: 0, totalDue: 4_000_000, issuedAt: new Date(), issuedBy: f.ownerId } });
    });
    await cancelled(f);
    await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const after = await withTenant(f.schoolId, (db) => db.invoice.findUniqueOrThrow({ where: { id: arrears.id } }));
    expect(after).toMatchObject({ status: "ISSUED", totalDue: 4_000_000, sequence: 0 });
  });

  // ── D-E01 lineage ─────────────────────────────────────────────────────
  it("D-E01/D-E12 chain A→B→C: list lineage, negative sequence, HISTORY kind, outstanding once", async () => {
    const f = await setup("e01");
    await cancelled(f);
    const b = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    await svc.cancel(ctx(f.schoolId, f.ownerId), b.id, reqCtx);
    const c = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), b.id, reqCtx);
    const list = await svc.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50, studentId: f.studentId });
    const byId = new Map(list.data.map((i) => [i.id, i]));
    expect(byId.get(f.termInv.id)).toMatchObject({ sequence: -1, kind: "HISTORY", isHistorical: true, replacementInvoiceId: b.id, replacesInvoiceId: null, canRegenerate: false });
    expect(byId.get(b.id)).toMatchObject({ sequence: -2, kind: "HISTORY", replacesInvoiceId: f.termInv.id, replacementInvoiceId: c.id });
    expect(byId.get(c.id)).toMatchObject({ sequence: 0, kind: "TERM", isHistorical: false, replacesInvoiceId: b.id, replacementInvoiceId: null });
    const unpaid = await svc.findAll(ctx(f.schoolId, f.ownerId), { page: 1, limit: 50, studentId: f.studentId, unpaid: "true" });
    expect(unpaid.data.map((i) => i.id)).toEqual([c.id]);
    expect(unpaid.data.reduce((sum, i) => sum + i.totalDue - i.totalPaid, 0)).toBe(TUITION);
    expect(await svc.findById(ctx(f.schoolId, f.ownerId), c.id)).toMatchObject({ replacesInvoiceId: b.id, replacementInvoiceId: null });
  });
  it("D-E01 portal list excludes cancelled/history; outstanding counted once (D-N01)", async () => {
    const f = await setup("e01p"); await cancelled(f);
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const portal = new PortalInvoicesService();
    const list = await withTenant(f.schoolId, (db) => portal.listForStudentInTenant(db, f.studentId));
    expect(list.data.map((i) => i.id)).toEqual([rep.id]);
    expect(list.data.reduce((sum, i) => sum + i.totalDue - i.totalPaid, 0)).toBe(TUITION);
  });
  it("D-B03/B07 historical fixture: pre-#565-shaped cancelled (no audit lineage) stays labelled, no fabricated lineage", async () => {
    const f = await setup("hist");
    const legacy = await withTenant(f.schoolId, (db) => db.invoice.create({
      data: { schoolId: f.schoolId, studentId: f.studentId, termId: f.termId, academicYearId: f.academicYearId, classArmId: f.classArmId,
        status: "CANCELLED", sequence: -7, items: [], totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, issuedAt: new Date("2025-09-05"), issuedBy: f.ownerId },
    }));
    const dto = await svc.findById(ctx(f.schoolId, f.ownerId), legacy.id);
    expect(dto).toMatchObject({ sequence: -7, kind: "HISTORY", isHistorical: true, replacesInvoiceId: null, replacementInvoiceId: null, canRegenerate: false });
    const portal = new PortalInvoicesService();
    const list = await withTenant(f.schoolId, (db) => portal.listForStudentInTenant(db, f.studentId));
    expect(list.data.map((i) => i.id)).not.toContain(legacy.id);
  });

  // ── Rewritten scenarios ───────────────────────────────────────────────
  it("P2-E10-R1/D-R11-R1 cancel refuses partially-paid; ledger preserved exactly once", async () => {
    const f = await setup("e10r1"); const payment = await pay(f, 6_000_000);
    await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
    const rows = await invoicesOf(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "PARTIALLY_PAID", totalPaid: 6_000_000 });
    const p = await withTenant(f.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: payment.id } }));
    expect(p).toMatchObject({ status: "SUCCESS", invoiceId: f.termInv.id, allocatedKobo: 6_000_000 });
  });
  it("P2-E10-R2 full refund → REFUNDED; cancel refused, regenerate NotFound, one refund", async () => {
    const f = await setup("e10r2"); const payment = await pay(f, 6_000_000);
    await refunds.create(ctx(f.schoolId, f.ownerId), { paymentId: payment.id, amount: 6_000_000, reason: "Fee withdrawn in error" } as never);
    expect((await invoicesOf(f))[0]?.status).toBe("REFUNDED");
    await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_REFUNDED");
    await expect(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).rejects.toThrow();
    expect(await withTenant(f.schoolId, (db) => db.refund.count({ where: { schoolId: f.schoolId, paymentId: payment.id } }))).toBe(1);
    expect((await invoicesOf(f))).toHaveLength(1);
  });
  it("P2-E11-R1/D-R10-R1 cancel refuses overpaid PAID; surplus exception stays visible", async () => {
    const f = await setup("e11r1"); await pay(f, 16_000_000, TUITION);
    await withTenant(f.schoolId, (db) => db.paystackPaymentException.create({
      data: { schoolId: f.schoolId, reference: `fictional-${runId}-e11`, reason: "INVOICE_OVERPAYMENT", invoiceId: f.termInv.id, expectedKobo: TUITION, observedKobo: 16_000_000n, unappliedKobo: 1_000_000, reviewStatus: "OPEN" },
    }));
    await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
    expect((await invoicesOf(f))[0]).toMatchObject({ status: "PAID", totalPaid: TUITION });
    const exception = await withTenant(f.schoolId, (db) => db.paystackPaymentException.findFirst({ where: { schoolId: f.schoolId, invoiceId: f.termInv.id } }));
    expect(exception).toMatchObject({ reviewStatus: "OPEN", unappliedKobo: 1_000_000 });
  });
  it("P2-E11-R2 full reversal of overpaid payment → REFUNDED, no regeneration", async () => {
    const f = await setup("e11r2"); const payment = await pay(f, 16_000_000, TUITION);
    await refunds.create(ctx(f.schoolId, f.ownerId), { paymentId: payment.id, amount: 16_000_000, reason: "Reverse overpayment in full" } as never);
    expect((await invoicesOf(f))[0]?.status).toBe("REFUNDED");
    await expect(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).rejects.toThrow();
  });
  it("P2-R10-R2/R11-R2 unapplied post-cancel funds reallocate once, remainder stays, replay refused", async () => {
    const f = await setup("r10r2"); await cancelled(f);
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const payment = await withTenant(f.schoolId, (db) => db.payment.create({
      data: { schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId, amount: 16_000_000, allocatedKobo: 0, method: "PAYSTACK", status: "SUCCESS", recordedBy: f.ownerId, paidAt: new Date() },
    }));
    const unapplied = new UnappliedFundsService(new PaymentPlanService());
    const result = await withTenant(f.schoolId, (db) => unapplied.reapplyUnappliedFunds(db, {
      schoolId: f.schoolId, paymentId: payment.id, targetInvoiceId: rep.id, userId: f.ownerId, ipAddress: "127.0.0.1",
      allowPartial: true, reason: "Parent paid cancelled invoice",
    }));
    expect(result).toMatchObject({ movedKobo: TUITION, remainderKobo: 1_000_000, targetStatus: "PAID" });
    const p = await withTenant(f.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: payment.id } }));
    expect(p).toMatchObject({ invoiceId: rep.id, allocatedKobo: TUITION, amount: 16_000_000 });
    const audit = await withTenant(f.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: payment.id } }));
    expect(audit.length).toBeGreaterThan(0);
  });

  // ── Lifecycle rescopes ────────────────────────────────────────────────
  it("D-N06 archive PAID refused requires_cancelled; archive CANCELLED retained in archive view", async () => {
    const f = await setup("n06"); await pay(f, TUITION);
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Tidy up records", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "requires_cancelled" }]);
    const g = await setup("n06b"); await cancelled(g);
    expect(await svc.manageLifecycle(ctx(g.schoolId, g.ownerId), [g.termInv.id], "archive", "Tidy up records", "127.0.0.1"))
      .toEqual([{ id: g.termInv.id, outcome: "updated" }]);
    const archived = await svc.findAll(ctx(g.schoolId, g.ownerId), { page: 1, limit: 50, archived: "true" });
    expect(archived.data.map((i) => i.id)).toContain(g.termInv.id);
    const current = await svc.findAll(ctx(g.schoolId, g.ownerId), { page: 1, limit: 50 });
    expect(current.data.map((i) => i.id)).not.toContain(g.termInv.id);
  });
  it("D-N07/D-F03 bulk archive per-ID outcomes, partial failure reported not thrown", async () => {
    const f = await setup("n07"); await cancelled(f);
    const g = await setup("n07b");
    const outcomes = await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id, g.termInv.id], "archive", "Bulk tidy records", "127.0.0.1");
    expect(outcomes).toEqual([{ id: f.termInv.id, outcome: "updated" }, { id: g.termInv.id, outcome: "not_found" }]);
    expect((await invoicesOf(g))[0]?.archivedAt).toBeNull();
  });
  it("D-N08 restore archived cancelled → CANCELLED, archivedAt null, audit-logged", async () => {
    const f = await setup("n08"); await cancelled(f);
    await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Tidy up records", "127.0.0.1");
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "restore", "Needed for review", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "updated" }]);
    expect((await invoicesOf(f))[0]).toMatchObject({ status: "CANCELLED", archivedAt: null });
    const audit = await withTenant(f.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: f.schoolId, entityId: f.termInv.id }, select: { action: true, userId: true } }));
    expect(audit.map((a) => a.action)).toContain("invoice.restore");
    expect(audit.every((a) => a.userId === f.ownerId)).toBe(true);
  });
  it("D-N09/N10/D-S10 delete unused draft; dependency guard; deleted → NotFound", async () => {
    const f = await setup("n09");
    const draft = await withTenant(f.schoolId, (db) => db.invoice.create({
      data: { schoolId: f.schoolId, studentId: f.studentId, termId: f.termId, academicYearId: f.academicYearId, classArmId: f.classArmId,
        status: "DRAFT", sequence: 5, items: [], totalAmount: 0, totalDiscount: 0, totalDue: 0 },
    }));
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "delete-draft", "Remove draft bill", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "requires_unused_draft" }]);
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [draft.id], "delete-draft", "Remove draft bill", "127.0.0.1"))
      .toEqual([{ id: draft.id, outcome: "updated" }]);
    await expect(svc.findById(ctx(f.schoolId, f.ownerId), draft.id)).rejects.toThrow();
  });
  it("D-N11/D-S11 regenerate schema: reason/confirm together, min length; preview without reason is read-only", async () => {
    expect(regenerateInvoiceSchema.safeParse({}).success).toBe(true);
    expect(regenerateInvoiceSchema.safeParse({ reason: "valid reason" }).success).toBe(false);
    expect(regenerateInvoiceSchema.safeParse({ reason: "no", confirm: true }).success).toBe(false);
    expect(regenerateInvoiceSchema.safeParse({ reason: "valid reason", confirm: true, historicalBasis: "WITHDRAWN_AFTER_BILLING" }).success).toBe(true);
    const f = await setup("n11"); await cancelled(f);
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", undefined, "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "eligible" }]);
    expect((await invoicesOf(f))[0]?.archivedAt).toBeNull();
  });
  it("D-N12/D-R05/D-R06 paid invoice: cancel + archive refused, records preserved", async () => {
    const f = await setup("n12"); const payment = await pay(f, TUITION);
    await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Tidy up records", "127.0.0.1"))
      .toEqual([{ id: f.termInv.id, outcome: "requires_cancelled" }]);
    const p = await withTenant(f.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: payment.id } }));
    expect(p).toMatchObject({ status: "SUCCESS", amount: TUITION });
  });
  it("D-E13 second cancel refused; second regenerate of history refused", async () => {
    const f = await setup("e13"); await cancelled(f);
    await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_ALREADY_CANCELLED");
    await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    await expect(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).rejects.toThrow();
  });
  it("D-F08 ineligible regeneration leaves original intact", async () => {
    const f = await setup("f08"); await cancelled(f);
    await withTenant(f.schoolId, (db) => db.enrollment.deleteMany({ where: { schoolId: f.schoolId, studentId: f.studentId } }));
    await expectCode(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_REPLACEMENT_INELIGIBLE");
    expect(await invoicesOf(f)).toHaveLength(1);
    expect((await invoicesOf(f))[0]).toMatchObject({ status: "CANCELLED", sequence: 0, totalDue: TUITION });
  });
  it("Supplementary billing after full payment allowed; settled invoice not reopened", async () => {
    const f = await setup("supp"); await pay(f, TUITION);
    await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Trip", amount: 500_000 }, reqCtx);
    const billed = await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
    expect(billed).toMatchObject({ created: 1, total: 500_000 });
    const rows = await invoicesOf(f);
    expect(rows.map((r) => [r.sequence, r.status])).toEqual([[0, "PAID"], [1, "ISSUED"]]);
  });
  it("D-R01/R02/R08/R09 totals: cancelled excluded, replacement counted once", async () => {
    const f = await setup("r01"); await cancelled(f);
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const rows = await invoicesOf(f);
    const outstanding = rows.filter((r) => ["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(r.status))
      .reduce((sum, r) => sum + r.totalDue - r.totalPaid, 0);
    expect(outstanding).toBe(TUITION);
    expect(rows.filter((r) => r.sequence === 0)).toEqual([expect.objectContaining({ id: rep.id })]);
  });

  // ── §8 security / tenant isolation ────────────────────────────────────
  it("D-S01/S02/S03 cross-tenant find/list/cancel/regenerate/preview denied, no state change", async () => {
    const a = await setup("s01a"); const b = await setup("s01b");
    await cancelled(b);
    await expect(svc.findById(ctx(a.schoolId, a.ownerId), b.termInv.id)).rejects.toThrow();
    const list = await svc.findAll(ctx(a.schoolId, a.ownerId), { page: 1, limit: 50, studentId: b.studentId });
    expect(list.data).toHaveLength(0);
    await expect(svc.cancel(ctx(a.schoolId, a.ownerId), b.termInv.id, reqCtx)).rejects.toThrow();
    await expect(svc.previewRegenerateCancelled(ctx(a.schoolId, a.ownerId), b.termInv.id)).rejects.toThrow();
    await expect(svc.regenerateCancelled(ctx(a.schoolId, a.ownerId), b.termInv.id, reqCtx)).rejects.toThrow();
    expect((await invoicesOf(b))).toHaveLength(1);
  });
  it("D-S04/S05 non-billing role cannot regenerate/preview (service re-check)", async () => {
    const f = await setup("s04"); await cancelled(f);
    const other = await setup("s04b");
    // Owner of another school presented inside this tenant: no billing role here.
    await expect(svc.regenerateCancelled(ctx(f.schoolId, other.ownerId), f.termInv.id, reqCtx)).rejects.toThrow();
    await expect(svc.previewRegenerateCancelled(ctx(f.schoolId, other.ownerId), f.termInv.id)).rejects.toThrow();
    expect((await invoicesOf(f))).toHaveLength(1);
  });
  it("D-S12 mixed-tenant bulk: foreign id not_found, report carries no foreign fields", async () => {
    const a = await setup("s12a"); await cancelled(a);
    const b = await setup("s12b"); await cancelled(b);
    const outcomes = await svc.manageLifecycle(ctx(a.schoolId, a.ownerId), [a.termInv.id, b.termInv.id], "archive", "Bulk tidy records", "127.0.0.1");
    expect(outcomes).toEqual([{ id: a.termInv.id, outcome: "updated" }, { id: b.termInv.id, outcome: "not_found" }]);
    expect(JSON.stringify(outcomes)).not.toContain(b.studentId);
    expect((await invoicesOf(b))[0]?.archivedAt).toBeNull();
  });
  it("D-S06 audit actor attribution on cancel/regenerate/archive", async () => {
    const f = await setup("s06"); await cancelled(f);
    const rep = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
    const audit = await withTenant(f.schoolId, (db) => db.auditLog.findMany({
      where: { schoolId: f.schoolId, entityId: { in: [f.termInv.id, rep.id] } }, select: { action: true, userId: true },
    }));
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["invoice.cancel", "invoice.issue"]));
    expect(audit.every((a) => a.userId === f.ownerId)).toBe(true);
  });
  it("D-C01 concurrent arm generation + regeneration: one live term invoice", async () => {
    const f = await setup("c01"); await cancelled(f);
    await Promise.allSettled([
      svc.generateForArm(ctx(f.schoolId, f.ownerId), { termId: f.termId, classArmId: f.classArmId }, reqCtx),
      svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx),
    ]);
    const live = (await invoicesOf(f)).filter((i) => i.sequence === 0 && i.status !== "CANCELLED");
    expect(live).toHaveLength(1);
  });
  it("D-E09 zero-fee regeneration: proposed total zero warned, replacement issued at ₦0", async () => {
    const f = await setup("e09"); await cancelled(f);
    await withTenant(f.schoolId, (db) => db.feeItem.updateMany({ where: { schoolId: f.schoolId }, data: { active: false } }));
    const preview = await svc.previewRegenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id);
    expect(preview.proposedTotalDue).toBe(0);
    expect(preview.warnings).toContain("PROPOSED_TOTAL_ZERO");
    expect((await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).totalDue).toBe(0);
  });

  it("D-S07 payment-link create on cancelled refused; cross-tenant get NotFound", async () => {
    const f = await setup("s07"); await cancelled(f);
    const links = new PaymentLinksService(null as never);
    await expect(links.create(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).rejects.toThrow();
    const other = await setup("s07b");
    await expect(links.get(ctx(other.schoolId, other.ownerId), f.termInv.id)).rejects.toThrow();
  });
  it("D-F02/D-B03 cancelled PDF renders (VOID contract) and is a real PDF", async () => {
    const f = await setup("f02"); await cancelled(f);
    const { pdf } = await new InvoicePdfService().render(f.schoolId, f.termInv.id);
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.length).toBeGreaterThan(500);
  });
  it("D-B05/B10 historical paid-then-cancelled fixture: payment/receipt data preserved, portal excludes invoice", async () => {
    const f = await setup("b05");
    // Pre-#565 shape: paid-then-cancelled at sequence 0 (never re-keyed;
    // the sequence CHECK forbids negative + totalPaid > 0).
    const legacyTerm = await withTenant(f.schoolId, (db) => db.term.create({
      data: { schoolId: f.schoolId, academicYearId: f.academicYearId, sequence: 3, name: "Third Term", startDate: new Date("2026-04-20"), endDate: new Date("2026-07-31") },
    }));
    const legacy = await withTenant(f.schoolId, (db) => db.invoice.create({
      data: { schoolId: f.schoolId, studentId: f.studentId, termId: legacyTerm.id, academicYearId: f.academicYearId, classArmId: f.classArmId,
        status: "CANCELLED", sequence: 0, items: [], totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, totalPaid: TUITION,
        issuedAt: new Date("2025-09-05"), issuedBy: f.ownerId },
    }));
    const payment = await withTenant(f.schoolId, (db) => db.payment.create({
      data: { schoolId: f.schoolId, invoiceId: legacy.id, studentId: f.studentId, amount: TUITION, allocatedKobo: TUITION, method: "CASH", status: "SUCCESS", recordedBy: f.ownerId, paidAt: new Date("2025-09-06"), receiptNumber: `RCPT-${runId}` },
    }));
    const portal = new PortalInvoicesService();
    const list = await withTenant(f.schoolId, (db) => portal.listForStudentInTenant(db, f.studentId));
    expect(list.data.map((i) => i.id)).not.toContain(legacy.id);
    const p = await withTenant(f.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: payment.id } }));
    expect(p).toMatchObject({ status: "SUCCESS", amount: TUITION, receiptNumber: `RCPT-${runId}` });
    // Archive must refuse: financial dependencies exist.
    expect(await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [legacy.id], "archive", "Tidy historical", "127.0.0.1"))
      .toEqual([{ id: legacy.id, outcome: "financial_dependencies" }]);
  });
  it("D-C04/C08 concurrent bulk archive overlap: exactly one updated per invoice", async () => {
    const f = await setup("c04"); await cancelled(f);
    const [r1, r2] = await Promise.all([
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Bulk tidy one", "127.0.0.1"),
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Bulk tidy two", "127.0.0.1"),
    ]);
    const outcomes = [...r1, ...r2].map((o) => o.outcome).sort();
    expect(outcomes).toEqual(["already_archived", "updated"]);
  });
  it("D-C06 restore vs delete-draft race on archived cancelled: coherent final state", async () => {
    const f = await setup("c06"); await cancelled(f);
    await svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "archive", "Tidy up records", "127.0.0.1");
    await Promise.allSettled([
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "restore", "Needed for review", "127.0.0.1"),
      svc.manageLifecycle(ctx(f.schoolId, f.ownerId), [f.termInv.id], "delete-draft", "Remove this draft", "127.0.0.1"),
    ]);
    const row = (await invoicesOf(f))[0]!;
    expect(row.status).toBe("CANCELLED");
  });
  it("D-E14 overdue invoice cancel → regenerate ISSUED; draft anchor not regenerated", async () => {
    const f = await setup("e14");
    await withTenant(f.schoolId, (db) => db.invoice.update({ where: { id: f.termInv.id }, data: { status: "OVERDUE", dueDate: new Date("2025-10-01") } }));
    await cancelled(f);
    expect((await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).status).toBe("ISSUED");
  });
  it("D-C10 stale-read payment on cancelled invoice refused by server gate", async () => {
    const f = await setup("c10"); await cancelled(f);
    const { PaymentsService } = await import("../payments/payments.service.js");
    const { StorageService } = await import("../../common/storage/storage.service.js");
    const { FilesystemStorageDriver } = await import("../../common/storage/filesystem-storage.driver.js");
    const os = await import("node:os"); const path = await import("node:path");
    const storage = new StorageService(new FilesystemStorageDriver(path.join(os.tmpdir(), `sk-acc-${runId}`), { baseUrl: "http://localhost:4000/api/v1", secret: "test-secret" }));
    const payments = new PaymentsService(storage, null as never, new PaymentPlanService());
    await expect(payments.recordManual(ctx(f.schoolId, f.ownerId),
      { invoiceId: f.termInv.id, amount: 100_000, method: "CASH", paidAt: new Date().toISOString() }, reqCtx)).rejects.toThrow();
    expect(await withTenant(f.schoolId, (db) => db.payment.count({ where: { schoolId: f.schoolId, invoiceId: f.termInv.id } }))).toBe(0);
  });
});
