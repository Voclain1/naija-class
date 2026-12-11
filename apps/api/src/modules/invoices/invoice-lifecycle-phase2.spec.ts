import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { AuthService } from "../auth/auth.service.js";
import { StudentChargeService } from "../finance/student-charge.service.js";
import { InvoiceGenerationService } from "./invoice-generation.service.js";
import { PaymentLinksService } from "./payment-links.service.js";
import { InstallmentRequestsService } from "../payments/installment-requests.service.js";
import { PaymentPlanService } from "../payments/payment-plan.service.js";

// PR #605 phase 2 — C5 supplementary anchor guard, C10 instalment lifecycle on
// cancel, T1 cancel-time payment-row guard, T4 markBilled single-writer pin,
// T7 defensive no-repair case. Fixture patterns copied from
// invoice-generation.service.spec.ts (same school/academic scaffolding).
//
// Amounts are kobo. TUITION is the term fee (₦150,000); charges are small
// hand-raised amounts so the ledger arithmetic stays readable.

const TUITION = 15_000_000;
const reqCtx = { ipAddress: "127.0.0.1", userAgent: null as string | null };
let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = String(100_000_000 + ((phoneCounter * 7919) % 899_999_999));
  return `+23492${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}
function ctx(schoolId: string, userId: string) {
  return { sessionId: "sess", userId, schoolId };
}
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof Error && (e as { code?: string }).code === code) return;
    throw e;
  }
  throw new Error(`expected rejection with code ${code}, but the call succeeded`);
}

describe("Invoice lifecycle phase 2 (C5 / C10 / T1 / T4 / T7)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const svc = new InvoiceGenerationService();
  const charges = new StudentChargeService();
  const requests = new InstallmentRequestsService(new PaymentPlanService());
  const plans = new PaymentPlanService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  async function makeSchool(suffix: string): Promise<{ schoolId: string; ownerId: string }> {
    const signed = await auth.signupOwner(
      {
        schoolName: `Lifecycle ${suffix} ${runId}`,
        schoolSlug: `lifecycle-${suffix}-${runId}`,
        ownerFirstName: "Bisi",
        ownerLastName: "Owner",
        ownerEmail: `lifecycle-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      reqCtx,
    );
    schoolIds.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    return { schoolId: signed.school.id, ownerId: signed.user.id };
  }

  async function makeAcademicStructure(schoolId: string) {
    return withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `2025/2026-${runId}`, startDate: new Date("2025-09-01"), endDate: new Date("2026-07-31") },
        select: { id: true },
      });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2025-12-15") },
        select: { id: true },
      });
      const level = await db.classLevel.findFirst({ where: { schoolId }, select: { id: true } });
      if (!level) throw new Error("No class level — check signup seed");
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: `Arm-${runId}`, code: `arm-${runId}` },
        select: { id: true },
      });
      return { academicYearId: year.id, termId: term.id, classLevelId: level.id, classArmId: arm.id };
    });
  }

  async function makeStudent(schoolId: string, suffix: string): Promise<string> {
    return withTenant(schoolId, async (db) => {
      const s = await db.student.create({
        data: {
          schoolId, admissionNumber: `ADM-LC-${suffix}-${runId}`,
          firstName: "Test", lastName: "Student", dateOfBirth: new Date("2010-01-01"), gender: "MALE",
        },
        select: { id: true },
      });
      return s.id;
    });
  }

  async function makeGuardian(schoolId: string, studentId: string): Promise<string> {
    return withTenant(schoolId, async (db) => {
      const g = await db.guardian.create({
        data: { schoolId, firstName: "Fictional", lastName: "Guardian", phone: randomPhone(), relationship: "MOTHER" },
        select: { id: true },
      });
      await db.studentGuardian.create({ data: { schoolId, studentId, guardianId: g.id, isPrimary: true, canPickup: true } });
      return g.id;
    });
  }

  async function enrollStudent(schoolId: string, studentId: string, classArmId: string, termId: string, academicYearId: string): Promise<void> {
    await withTenant(schoolId, async (db) => {
      await db.enrollment.create({ data: { schoolId, studentId, classArmId, termId, academicYearId, status: "ENROLLED" } });
    });
  }

  async function makeFeeSetup(schoolId: string, ownerId: string, classLevelId: string, termId: string): Promise<void> {
    await withTenant(schoolId, async (db) => {
      const cat = await db.feeCategory.create({ data: { schoolId, name: `Tuition-${runId}`, createdBy: ownerId }, select: { id: true } });
      await db.feeItem.create({
        data: { schoolId, categoryId: cat.id, name: "Term Tuition", amount: TUITION, classLevelId, termId, createdBy: ownerId },
        select: { id: true },
      });
    });
  }

  async function invoicesOf(schoolId: string, studentId: string) {
    return withTenant(schoolId, (db) =>
      db.invoice.findMany({ where: { schoolId, studentId }, orderBy: { sequence: "asc" },
        select: { id: true, sequence: true, status: true, totalDue: true, totalPaid: true, totalAmount: true, classArmId: true, items: true } }),
    );
  }

  async function invoiceRow(schoolId: string, invoiceId: string) {
    return withTenant(schoolId, (db) =>
      db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, select: { id: true, status: true, totalDue: true, totalPaid: true, totalAmount: true } }),
    );
  }

  async function chargeRow(schoolId: string, chargeId: string) {
    return withTenant(schoolId, (db) =>
      db.studentCharge.findUniqueOrThrow({ where: { id: chargeId }, select: { status: true, invoiceId: true } }),
    );
  }

  async function auditActions(schoolId: string, entityId: string) {
    return withTenant(schoolId, (db) =>
      db.auditLog.findMany({ where: { schoolId, entityId }, select: { action: true }, orderBy: { createdAt: "asc" } }),
    );
  }

  /** A billed term invoice + one OPEN charge raised after it, the C5 baseline. */
  async function setupTermInvoice(suffix: string) {
    const { schoolId, ownerId } = await makeSchool(suffix);
    const s = await makeAcademicStructure(schoolId);
    await makeFeeSetup(schoolId, ownerId, s.classLevelId, s.termId);
    const studentId = await makeStudent(schoolId, suffix);
    await enrollStudent(schoolId, studentId, s.classArmId, s.termId, s.academicYearId);
    await svc.generateForArm(ctx(schoolId, ownerId), { termId: s.termId, classArmId: s.classArmId }, reqCtx);
    const [termInv] = await invoicesOf(schoolId, studentId);
    return { schoolId, ownerId, ...s, studentId, termInv: termInv! };
  }

  async function makePlan(schoolId: string, ownerId: string, invoiceId: string, amounts: number[]) {
    return withTenant(schoolId, async (db) => {
      const plan = await db.paymentPlan.create({
        data: {
          schoolId, invoiceId, name: "Two parts", createdBy: ownerId,
          installments: { create: amounts.map((amount, i) => ({ schoolId, amount, dueDate: new Date(`2025-1${i}-01`) })) },
        },
        select: { id: true, installments: { select: { id: true } } },
      });
      return plan;
    });
  }

  async function makeRequest(schoolId: string, invoiceId: string, guardianId: string, status: "PENDING" | "COUNTERED") {
    return withTenant(schoolId, async (db) => {
      const row = await db.installmentRequest.create({
        data: {
          schoolId, invoiceId, guardianId, status, revision: 1,
          schedule: [
            { amount: TUITION / 2, dueDate: "2025-10-01" },
            { amount: TUITION / 2, dueDate: "2025-11-01" },
          ],
          explanation: "Test request",
        },
        select: { id: true, status: true, revision: true },
      });
      return row;
    });
  }

  // ─── C5: the supplementary anchor guard ───────────────────────────────────

  describe("C5 — waiting charges only bill against a live term invoice", () => {
    it("P2-C5-01: cancelled anchor → preview waits ANCHOR_CANCELLED, bill creates 0", async () => {
      const f = await setupTermInvoice("c5-01");
      const charge = await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const preview = await svc.previewWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId });
      expect(preview.toBill).toHaveLength(0);
      expect(preview.totalToBill).toBe(0);
      expect(preview.waitingForTermInvoice).toBe(1);
      expect(preview.waiting).toEqual([{ studentId: f.studentId, studentName: "Test Student", admissionNumber: expect.stringContaining("ADM-LC-c5-01"), reason: "ANCHOR_CANCELLED", anchorStatus: "CANCELLED" }]);
      const result = await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      expect(result).toEqual({ created: 0, chargesBilled: 0, total: 0, skipped: [{ studentId: f.studentId, reason: "ANCHOR_CANCELLED" }] });
      expect((await chargeRow(f.schoolId, charge.id)).status).toBe("OPEN");
    });

    it("P2-C5-02: cancel → blocked bill → regenerate carries the released charges", async () => {
      const f = await setupTermInvoice("c5-02");
      const charge = await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      // The charge rides on the term invoice only if raised before generation;
      // raise-then-regenerate covers the released-charge path instead: cancel
      // the fee-only invoice, then the charge is OPEN and waits.
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      expect((await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx)).created).toBe(0);
      const replacement = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      expect(replacement.status).toBe("ISSUED");
      expect(replacement.totalAmount).toBe(TUITION + 40_000);
      expect(replacement.chargesCarried).toEqual({ count: 1, totalKobo: 40_000 });
      expect((await chargeRow(f.schoolId, charge.id)).status).toBe("BILLED");
      const all = await invoicesOf(f.schoolId, f.studentId);
      expect(all.filter((i) => i.status !== "CANCELLED").map((i) => i.sequence)).toEqual([0]);
    });

    it("P2-C5-03: old charges on the replacement, new charge on a supplementary — none billed twice", async () => {
      const f = await setupTermInvoice("c5-03");
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const replacement = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      expect(replacement.totalAmount).toBe(TUITION + 40_000);
      const fresh = await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Trip", amount: 5_000 }, reqCtx);
      const billed = await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      expect(billed).toMatchObject({ created: 1, chargesBilled: 1, total: 5_000 });
      const all = await invoicesOf(f.schoolId, f.studentId);
      const live = all.filter((i) => i.status !== "CANCELLED");
      expect(live.map((i) => i.sequence)).toEqual([0, 1]);
      expect(live[0]!.totalAmount).toBe(TUITION + 40_000);
      expect(live[1]!.totalAmount).toBe(5_000);
      expect((await chargeRow(f.schoolId, fresh.id)).invoiceId).toBe(live[1]!.id);
      const ledger = live.reduce((sum, i) => sum + i.totalDue, 0);
      expect(ledger).toBe(TUITION + 45_000);
    });

    it("P2-C5-04: DRAFT anchor waits; nothing billed, charges stay OPEN", async () => {
      const { schoolId, ownerId } = await makeSchool("c5-04");
      const s = await makeAcademicStructure(schoolId);
      const studentId = await makeStudent(schoolId, "c5-04");
      await enrollStudent(schoolId, studentId, s.classArmId, s.termId, s.academicYearId);
      await withTenant(schoolId, (db) =>
        db.invoice.create({
          data: { schoolId, studentId, termId: s.termId, academicYearId: s.academicYearId, classArmId: s.classArmId, status: "DRAFT", items: [], totalAmount: TUITION, totalDiscount: 0, totalDue: TUITION, totalPaid: 0 },
        }),
      );
      await charges.raiseByHand(ctx(schoolId, ownerId), { studentId, termId: s.termId, description: "Bus", amount: 40_000 }, reqCtx);
      const preview = await svc.previewWaitingCharges(ctx(schoolId, ownerId), { termId: s.termId });
      expect(preview.waiting).toEqual([expect.objectContaining({ studentId, reason: "ANCHOR_DRAFT", anchorStatus: "DRAFT" })]);
      const result = await svc.billWaitingCharges(ctx(schoolId, ownerId), { termId: s.termId }, reqCtx);
      expect(result.created).toBe(0);
      expect(result.skipped).toEqual([{ studentId, reason: "ANCHOR_DRAFT" }]);
    });

    it("P2-C5-05: PAID anchor is billable — supplementary created, term invoice untouched", async () => {
      const f = await setupTermInvoice("c5-05");
      await withTenant(f.schoolId, (db) =>
        db.invoice.update({ where: { id: f.termInv.id }, data: { status: "PAID", totalPaid: TUITION } }),
      );
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      const result = await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      expect(result).toMatchObject({ created: 1, chargesBilled: 1, total: 40_000 });
      const term = await invoiceRow(f.schoolId, f.termInv.id);
      expect(term).toMatchObject({ status: "PAID", totalDue: TUITION, totalPaid: TUITION });
    });

    it("P2-C5-06: REFUNDED anchor waits (defensive — documents the table)", async () => {
      const f = await setupTermInvoice("c5-06");
      await withTenant(f.schoolId, (db) =>
        db.invoice.update({ where: { id: f.termInv.id }, data: { status: "REFUNDED", totalPaid: TUITION } }),
      );
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      const preview = await svc.previewWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId });
      expect(preview.waiting).toEqual([expect.objectContaining({ studentId: f.studentId, reason: "ANCHOR_REFUNDED", anchorStatus: "REFUNDED" })]);
      expect((await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx)).created).toBe(0);
    });

    it("P2-C5-07: moved student → supplementary carries the CURRENT arm", async () => {
      const f = await setupTermInvoice("c5-07");
      const arm2 = await withTenant(f.schoolId, (db) =>
        db.classArm.create({ data: { schoolId: f.schoolId, classLevelId: f.classLevelId, name: `Arm2-${runId}`, code: `arm2-${runId}` }, select: { id: true } }),
      );
      // Move: update the single current enrolment to arm 2. There is no
      // "ambiguous enrolments" state to test — enrollments has one row per
      // student+term (enrollments_school_id_student_id_term_id_key), so a
      // second ENROLLED row for the same term cannot exist; the anchor
      // snapshot is only a fallback for zero enrolments, never for two.
      await withTenant(f.schoolId, (db) =>
        db.enrollment.updateMany({ where: { schoolId: f.schoolId, studentId: f.studentId, termId: f.termId }, data: { classArmId: arm2.id } }),
      );
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      const [, supp] = await invoicesOf(f.schoolId, f.studentId);
      expect(supp!.classArmId).toBe(arm2.id);
      // Move back the same way; the next supplementary follows the new arm.
      await withTenant(f.schoolId, (db) =>
        db.enrollment.updateMany({ where: { schoolId: f.schoolId, studentId: f.studentId, termId: f.termId }, data: { classArmId: f.classArmId } }),
      );
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Trip", amount: 5_000 }, reqCtx);
      await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      const all = await invoicesOf(f.schoolId, f.studentId);
      expect(all[2]!.classArmId).toBe(f.classArmId);
    });

    it("P2-C5-08: two concurrent bill presses bill each charge exactly once", async () => {
      const f = await setupTermInvoice("c5-08");
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      const results = await Promise.allSettled([
        svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx),
        svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx),
      ]);
      const created = results.flatMap((r) => (r.status === "fulfilled" ? [r.value.created] : []));
      expect(created.reduce((a, b) => a + b, 0)).toBe(1);
      for (const r of results) {
        if (r.status === "rejected") {
          expect((r.reason as { code?: string }).code).toBe("SUPPLEMENTARY_SEQUENCE_CONFLICT");
        }
      }
      const all = await invoicesOf(f.schoolId, f.studentId);
      expect(all.map((i) => i.sequence)).toEqual([0, 1]);
    });

    it("P2-C5-09: anchor cancelled between preview and bill → bill re-guards, 0 created, no 500", async () => {
      const f = await setupTermInvoice("c5-09");
      await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      const preview = await svc.previewWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId });
      expect(preview.toBill).toHaveLength(1);
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const result = await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      expect(result.created).toBe(0);
      expect(result.skipped).toEqual([{ studentId: f.studentId, reason: "ANCHOR_CANCELLED" }]);
    });
  });

  // ─── C10: instalment lifecycle on cancel ──────────────────────────────────

  describe("C10 — cancel withdraws open instalment requests, keeps plans as history", () => {
    it("P2-C10-01: plan survives cancel as history; other invoice's request untouched; link create refused", async () => {
      const f = await setupTermInvoice("c10-01");
      const guardianId = await makeGuardian(f.schoolId, f.studentId);
      await makePlan(f.schoolId, f.ownerId, f.termInv.id, [TUITION / 2, TUITION / 2]);
      // Control: a PENDING request on a DIFFERENT invoice in the same school.
      const other = await makeStudent(f.schoolId, "c10-01b");
      await enrollStudent(f.schoolId, other, f.classArmId, f.termId, f.academicYearId);
      await svc.generateForArm(ctx(f.schoolId, f.ownerId), { termId: f.termId, classArmId: f.classArmId }, reqCtx);
      const [otherInv] = await invoicesOf(f.schoolId, other);
      const control = await makeRequest(f.schoolId, otherInv!.id, guardianId, "PENDING");
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const plan = await withTenant(f.schoolId, (db) =>
        db.paymentPlan.findFirst({ where: { schoolId: f.schoolId, invoiceId: f.termInv.id }, select: { id: true, installments: { select: { id: true, amount: true, paid: true } } } }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.installments).toHaveLength(2);
      const controlRow = await withTenant(f.schoolId, (db) =>
        db.installmentRequest.findUniqueOrThrow({ where: { id: control.id }, select: { status: true } }),
      );
      expect(controlRow.status).toBe("PENDING");
      const links = new PaymentLinksService({} as never);
      await expectCode(
        links.create(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx),
        "PAYMENT_LINK_INVOICE_NOT_PAYABLE",
      );
    });

    it("P2-C10-02: PENDING + COUNTERED requests → WITHDRAWN, one audit row each, visible as history", async () => {
      const f = await setupTermInvoice("c10-02");
      const guardianId = await makeGuardian(f.schoolId, f.studentId);
      const p = await makeRequest(f.schoolId, f.termInv.id, guardianId, "PENDING");
      // One open request per invoice (installment_requests_one_open_per_invoice),
      // so the COUNTERED case lives on a second student's invoice in the
      // same school — same cancel path, same WITHDRAWN outcome.
      const other = await makeStudent(f.schoolId, "c10-02b");
      await enrollStudent(f.schoolId, other, f.classArmId, f.termId, f.academicYearId);
      await svc.generateForArm(ctx(f.schoolId, f.ownerId), { termId: f.termId, classArmId: f.classArmId }, reqCtx);
      const [otherInv] = await invoicesOf(f.schoolId, other);
      const c = await makeRequest(f.schoolId, otherInv!.id, guardianId, "COUNTERED");
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      await svc.cancel(ctx(f.schoolId, f.ownerId), otherInv!.id, reqCtx);
      const rows = await withTenant(f.schoolId, (db) =>
        db.installmentRequest.findMany({ where: { schoolId: f.schoolId, invoiceId: { in: [f.termInv.id, otherInv!.id] } }, select: { id: true, status: true } }),
      );
      expect(rows).toEqual(expect.arrayContaining([
        { id: p.id, status: "WITHDRAWN" },
        { id: c.id, status: "WITHDRAWN" },
      ]));
      for (const row of rows) {
        const actions = (await auditActions(f.schoolId, row.id)).map((a) => a.action);
        expect(actions).toContain("installment-request.withdrawn");
        expect(actions).not.toContain("installment-request.approved");
      }
      const view = await requests.staffView(ctx(f.schoolId, f.ownerId), f.termInv.id);
      expect(view.actionable).toHaveLength(0);
      expect(view.history.map((r) => r.id)).toEqual([p.id]);
      const guardianView = await requests.guardianView({ sessionId: "sess", guardianId, schoolId: f.schoolId }, f.studentId, f.termInv.id);
      expect(guardianView.requests.map((r) => r.status)).toEqual(["WITHDRAWN"]);
      const otherView = await requests.staffView(ctx(f.schoolId, f.ownerId), otherInv!.id);
      expect(otherView.actionable).toHaveLength(0);
      expect(otherView.history.map((r) => r.id)).toEqual([c.id]);
    });

    it("P2-C10-03: deciding a WITHDRAWN request → CHANGED; deciding a non-withdrawn PENDING on a cancelled invoice → UNAVAILABLE", async () => {
      const f = await setupTermInvoice("c10-03");
      const guardianId = await makeGuardian(f.schoolId, f.studentId);
      const withdrawn = await makeRequest(f.schoolId, f.termInv.id, guardianId, "PENDING");
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      await expectCode(
        requests.decide(ctx(f.schoolId, f.ownerId), f.termInv.id, withdrawn.id, { action: "APPROVE", revision: 1 }),
        "INSTALLMENT_REQUEST_CHANGED",
      );
      // Pre-Phase-2 shape, built by direct DB setup: a PENDING request the
      // cancel never withdrew (simulates a row created before this fix).
      const stale = await withTenant(f.schoolId, (db) =>
        db.installmentRequest.create({
          data: {
            schoolId: f.schoolId, invoiceId: f.termInv.id, guardianId, status: "PENDING", revision: 1,
            schedule: [
              { amount: TUITION / 2, dueDate: "2025-10-01" },
              { amount: TUITION / 2, dueDate: "2025-11-01" },
            ],
            explanation: "Pre-fix row",
          },
          select: { id: true },
        }),
      );
      await expectCode(
        requests.decide(ctx(f.schoolId, f.ownerId), f.termInv.id, stale.id, { action: "APPROVE", revision: 1 }),
        "INSTALLMENT_REQUEST_UNAVAILABLE",
      );
    });

    it("P2-C10-04: regenerate carries hadPlan; replacement has no plan/requests; a fresh plan can be created", async () => {
      const f = await setupTermInvoice("c10-04");
      const guardianId = await makeGuardian(f.schoolId, f.studentId);
      await makePlan(f.schoolId, f.ownerId, f.termInv.id, [TUITION / 2, TUITION / 2]);
      await makeRequest(f.schoolId, f.termInv.id, guardianId, "PENDING");
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const replacement = await svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      expect(replacement.previousPlan).toEqual({ hadPlan: true });
      const planOnReplacement = await withTenant(f.schoolId, (db) =>
        db.paymentPlan.findFirst({ where: { schoolId: f.schoolId, invoiceId: replacement.id } }),
      );
      expect(planOnReplacement).toBeNull();
      const requestsOnReplacement = await withTenant(f.schoolId, (db) =>
        db.installmentRequest.findMany({ where: { schoolId: f.schoolId, invoiceId: replacement.id } }),
      );
      expect(requestsOnReplacement).toHaveLength(0);
      const fresh = await plans.create(ctx(f.schoolId, f.ownerId), {
        invoiceId: replacement.id,
        name: "Fresh plan",
        installments: [
          { amount: replacement.totalDue / 2, dueDate: "2026-01-01" },
          { amount: replacement.totalDue / 2, dueDate: "2026-02-01" },
        ],
      });
      expect(fresh.installments).toHaveLength(2);
    });

    it("P2-C10-05: cancel refuses an invoice with an instalment paid (documents the non-case)", async () => {
      const f = await setupTermInvoice("c10-05");
      const plan = await makePlan(f.schoolId, f.ownerId, f.termInv.id, [TUITION / 2, TUITION / 2]);
      await withTenant(f.schoolId, (db) =>
        db.payment.create({
          data: {
            schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId,
            amount: TUITION / 2, installmentId: plan.installments[0]!.id, method: "CASH", status: "SUCCESS",
            recordedBy: f.ownerId, paidAt: new Date(),
          },
        }),
      );
      await withTenant(f.schoolId, (db) =>
        db.invoice.update({ where: { id: f.termInv.id }, data: { status: "PARTIALLY_PAID", totalPaid: TUITION / 2 } }),
      );
      await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
      expect((await invoiceRow(f.schoolId, f.termInv.id)).status).toBe("PARTIALLY_PAID");
    });

    it("P2-C10-06: cancel touches only its own invoice's requests (control student unchanged)", async () => {
      const f = await setupTermInvoice("c10-06");
      const guardianId = await makeGuardian(f.schoolId, f.studentId);
      const mine = await makeRequest(f.schoolId, f.termInv.id, guardianId, "PENDING");
      const other = await makeStudent(f.schoolId, "c10-06b");
      await enrollStudent(f.schoolId, other, f.classArmId, f.termId, f.academicYearId);
      await svc.generateForArm(ctx(f.schoolId, f.ownerId), { termId: f.termId, classArmId: f.classArmId }, reqCtx);
      const [otherInv] = await invoicesOf(f.schoolId, other);
      const theirs = await makeRequest(f.schoolId, otherInv!.id, guardianId, "PENDING");
      await svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx);
      const mineRow = await withTenant(f.schoolId, (db) => db.installmentRequest.findUniqueOrThrow({ where: { id: mine.id }, select: { status: true } }));
      const theirsRow = await withTenant(f.schoolId, (db) => db.installmentRequest.findUniqueOrThrow({ where: { id: theirs.id }, select: { status: true } }));
      expect(mineRow.status).toBe("WITHDRAWN");
      expect(theirsRow.status).toBe("PENDING");
      const view = await requests.staffView(ctx(f.schoolId, f.ownerId), otherInv!.id);
      expect(view.actionable.map((r) => r.id)).toEqual([theirs.id]);
    });
  });

  // ─── T1: cancel-time payment-row guard ────────────────────────────────────

  describe("T1 — cancel refuses an invoice with recorded payments even when totalPaid is stale", () => {
    it("P2-T1-01: SUCCESS payment row with totalPaid 0 (crash window) → INVOICE_HAS_PAYMENTS, invoice stays ISSUED", async () => {
      const f = await setupTermInvoice("t1-01");
      const payment = await withTenant(f.schoolId, (db) =>
        db.payment.create({
          data: {
            schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId,
            amount: TUITION, method: "CASH", status: "SUCCESS", recordedBy: f.ownerId, paidAt: new Date(),
          },
          select: { id: true, status: true },
        }),
      );
      await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
      expect((await invoiceRow(f.schoolId, f.termInv.id)).status).toBe("ISSUED");
      const row = await withTenant(f.schoolId, (db) => db.payment.findUniqueOrThrow({ where: { id: payment.id }, select: { status: true } }));
      expect(row.status).toBe("SUCCESS");
    });

    it("P2-T1-02: a second manual payment heals totalPaid/status; cancel is then refused on status", async () => {
      const { PaymentsService } = await import("../payments/payments.service.js");
      const { StorageService } = await import("../../common/storage/storage.service.js");
      const { FilesystemStorageDriver } = await import("../../common/storage/filesystem-storage.driver.js");
      const os = await import("node:os");
      const path = await import("node:path");
      const driver = new FilesystemStorageDriver(path.join(os.tmpdir(), `sk-test-${runId}-t1`), { baseUrl: "http://localhost:4000/api/v1", secret: "test-secret" });
      const storage = new StorageService(driver);
      const payments = new PaymentsService(storage, null as never, new PaymentPlanService());

      const f = await setupTermInvoice("t1-02");
      await withTenant(f.schoolId, (db) =>
        db.payment.create({
          data: {
            schoolId: f.schoolId, invoiceId: f.termInv.id, studentId: f.studentId,
            amount: TUITION / 2, method: "CASH", status: "SUCCESS", recordedBy: f.ownerId, paidAt: new Date(),
          },
        }),
      );
      // The next write recomputes from the ledger: totalPaid heals to the
      // crashed row's amount plus this one, and the status follows.
      await payments.recordManual(ctx(f.schoolId, f.ownerId), { invoiceId: f.termInv.id, amount: TUITION / 2, method: "CASH", paidAt: new Date().toISOString() }, reqCtx);
      const healed = await invoiceRow(f.schoolId, f.termInv.id);
      expect(healed).toMatchObject({ status: "PAID", totalPaid: TUITION });
      await expectCode(svc.cancel(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx), "INVOICE_HAS_PAYMENTS");
    });
  });

  // ─── T4: markBilled is the sole BILLED writer ─────────────────────────────

  describe("T4 — markBilled pins the single-writer guard", () => {
    it("markBilled on an already-BILLED charge throws CHARGE_NOT_OPEN and creates no invoice", async () => {
      const f = await setupTermInvoice("t4");
      const charge = await charges.raiseByHand(ctx(f.schoolId, f.ownerId), { studentId: f.studentId, termId: f.termId, description: "Bus", amount: 40_000 }, reqCtx);
      await svc.billWaitingCharges(ctx(f.schoolId, f.ownerId), { termId: f.termId }, reqCtx);
      expect((await chargeRow(f.schoolId, charge.id)).status).toBe("BILLED");
      await expectCode(
        withTenant(f.schoolId, (db) =>
          charges.markBilled(db, { schoolId: f.schoolId, userId: f.ownerId, ipAddress: "127.0.0.1" }, [charge.id], f.termInv.id),
        ),
        "CHARGE_NOT_OPEN",
      );
      expect((await invoicesOf(f.schoolId, f.studentId)).filter((i) => i.status !== "CANCELLED")).toHaveLength(2);
    });
  });

  // ─── T7: defensive — no repair path ───────────────────────────────────────

  describe("T7 — a cancelled invoice with totalPaid > 0 is never silently repaired", () => {
    it("regenerateCancelled returns NotFound and creates no replacement", async () => {
      const f = await setupTermInvoice("t7");
      await withTenant(f.schoolId, (db) =>
        db.invoice.update({ where: { id: f.termInv.id }, data: { status: "CANCELLED", totalPaid: TUITION } }),
      );
      await expect(svc.regenerateCancelled(ctx(f.schoolId, f.ownerId), f.termInv.id, reqCtx)).rejects.toBeInstanceOf(Error);
      const all = await invoicesOf(f.schoolId, f.studentId);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ status: "CANCELLED", totalPaid: TUITION });
    });
  });
});
