import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { PortalInvoicesService } from "../portal-finance/portal-invoices.service.js";
import { AuthService } from "../auth/auth.service.js";
import {
  applyInvoiceArmBackfill,
  planInvoiceArmBackfill,
} from "./invoice-arm-backfill.js";
import { InvoiceGenerationService } from "./invoice-generation.service.js";
import { buildSnapshot, computeRuleDiscount } from "./invoice-snapshot.js";

// Phase 3 / Slice 6 CP1 — invoice generation spec.
//
// Part 1 (describe "buildSnapshot"): pure-function unit tests — no DB.
//   Covers: fee-scope matching, discount computation (PERCENTAGE, FIXED_AMOUNT,
//   FULL_WAIVER), stacking, capping, basis-point integer arithmetic.
//
// Part 2 (describe "InvoiceGenerationService"): integration tests — real DB.
//   Covers: generateForArm (happy path, re-generate idempotency, empty arm),
//   previewForArm, findById, findAll, cancel (valid + rejection states).

// ─────────────────────────────────────────────────────────────────────────────
// Part 1 — pure-function unit tests (no DB)
// ─────────────────────────────────────────────────────────────────────────────

describe("computeRuleDiscount", () => {
  const base = { id: "r1", name: "Test", feeItemId: null, feeCategoryId: null };

  it("PERCENTAGE: 1000 bp on 15_000_000 kobo = 1_500_000 kobo (no float)", () => {
    const result = computeRuleDiscount(15_000_000, {
      ...base,
      discountType: "PERCENTAGE",
      value: 1000,
    });
    expect(result).toBe(1_500_000);
  });

  it("PERCENTAGE: truncates fractional kobo — Math.floor, never rounds up", () => {
    // 1 kobo * 3333 bp = 0.3333 → floor → 0
    expect(computeRuleDiscount(1, { ...base, discountType: "PERCENTAGE", value: 3333 })).toBe(0);
    // 3 kobo * 3333 bp = 0.9999 → floor → 0
    expect(computeRuleDiscount(3, { ...base, discountType: "PERCENTAGE", value: 3333 })).toBe(0);
    // 10000 kobo * 3333 bp = 3333 → exact
    expect(computeRuleDiscount(10_000, { ...base, discountType: "PERCENTAGE", value: 3333 })).toBe(3333);
  });

  it("PERCENTAGE: 9999 bp on 10_000 kobo = 9_999 kobo (max basis points)", () => {
    expect(computeRuleDiscount(10_000, { ...base, discountType: "PERCENTAGE", value: 9999 })).toBe(9999);
  });

  it("FIXED_AMOUNT: returns the raw value (kobo), not capped — capping is caller's job", () => {
    // Even if value > item amount, computeRuleDiscount returns the raw value.
    expect(
      computeRuleDiscount(100, { ...base, discountType: "FIXED_AMOUNT", value: 500 }),
    ).toBe(500);
  });

  it("FIXED_AMOUNT: returns value for typical case", () => {
    expect(
      computeRuleDiscount(15_000_000, { ...base, discountType: "FIXED_AMOUNT", value: 500_000 }),
    ).toBe(500_000);
  });

  it("FULL_WAIVER: always equals the item amount", () => {
    expect(computeRuleDiscount(5_000_000, { ...base, discountType: "FULL_WAIVER", value: null })).toBe(5_000_000);
    expect(computeRuleDiscount(1, { ...base, discountType: "FULL_WAIVER", value: null })).toBe(1);
  });
});

describe("buildSnapshot", () => {
  const tuitionCatId = "cat-tuition";
  const hostelfCatId = "cat-hostel";

  const tuitionItem: Parameters<typeof buildSnapshot>[0][0] = {
    id: "item-tuition",
    name: "Tuition Fee",
    amount: 15_000_000, // ₦150,000 in kobo
    categoryId: tuitionCatId,
    categoryName: "Tuition",
  };
  const hostelItem: Parameters<typeof buildSnapshot>[0][0] = {
    id: "item-hostel",
    name: "Hostel Fee",
    amount: 8_000_000, // ₦80,000 in kobo
    categoryId: hostelfCatId,
    categoryName: "Hostel",
  };

  it("no discount rules → totals equal sum of amounts, netAmount = amount", () => {
    const result = buildSnapshot([tuitionItem, hostelItem], []);
    expect(result.totalAmount).toBe(23_000_000);
    expect(result.totalDiscount).toBe(0);
    expect(result.totalDue).toBe(23_000_000);
    expect(result.items[0].netAmount).toBe(15_000_000);
    expect(result.items[1].netAmount).toBe(8_000_000);
  });

  it("charges follow the fee items as their own lines, and no discount reaches them (CP5.1)", () => {
    const waiver = {
      id: "r1",
      name: "Full waiver on everything in Tuition",
      feeItemId: null,
      feeCategoryId: tuitionCatId,
      discountType: "FULL_WAIVER" as const,
      value: null,
    };
    const result = buildSnapshot([tuitionItem], [waiver], [
      { id: "ch-1", kind: "TRANSPORT", description: "Transport — Route A", amount: 3_000_000 },
      { id: "ch-2", kind: "OTHER", description: "Excursion", amount: 500_000 },
    ]);
    expect(result.items.map((i) => i.feeItemId ?? i.chargeId)).toEqual(["item-tuition", "ch-1", "ch-2"]);
    expect(result.items[1]).toEqual({
      feeItemId: null,
      chargeId: "ch-1",
      categoryName: "Transport",
      feeName: "Transport — Route A",
      amount: 3_000_000,
      discountsApplied: [],
      netAmount: 3_000_000,
    });
    expect(result.totalAmount).toBe(18_500_000);
    expect(result.totalDiscount).toBe(15_000_000);
    expect(result.totalDue).toBe(3_500_000);
  });

  it("charges alone make a supplementary snapshot", () => {
    const result = buildSnapshot([], [], [{ id: "ch-1", kind: "HOSTEL", description: "Hostel", amount: 7 }]);
    expect(result).toMatchObject({ totalAmount: 7, totalDiscount: 0, totalDue: 7 });
    expect(result.items[0]!.categoryName).toBe("Hostel");
  });

  it("empty fee items → all zeros", () => {
    const result = buildSnapshot([], []);
    expect(result.totalAmount).toBe(0);
    expect(result.totalDiscount).toBe(0);
    expect(result.totalDue).toBe(0);
    expect(result.items).toHaveLength(0);
  });

  it("feeItemId rule targets only the matching item", () => {
    const rule = {
      id: "r1",
      name: "Tuition 10% off",
      feeItemId: "item-tuition",
      feeCategoryId: null,
      discountType: "PERCENTAGE" as const,
      value: 1000,
    };
    const result = buildSnapshot([tuitionItem, hostelItem], [rule]);
    // Tuition: 10% of 15_000_000 = 1_500_000
    expect(result.items[0].discountsApplied).toHaveLength(1);
    expect(result.items[0].discountsApplied[0].discountAmount).toBe(1_500_000);
    expect(result.items[0].netAmount).toBe(13_500_000);
    // Hostel: unaffected
    expect(result.items[1].discountsApplied).toHaveLength(0);
    expect(result.items[1].netAmount).toBe(8_000_000);
    expect(result.totalDiscount).toBe(1_500_000);
    expect(result.totalDue).toBe(21_500_000);
  });

  it("feeCategoryId rule targets all items in that category", () => {
    const extraTuitionItem = { ...tuitionItem, id: "item-tuition-2", name: "Lab Fee" };
    const rule = {
      id: "r1",
      name: "Tuition category 10%",
      feeItemId: null,
      feeCategoryId: tuitionCatId,
      discountType: "PERCENTAGE" as const,
      value: 1000,
    };
    const result = buildSnapshot([tuitionItem, extraTuitionItem, hostelItem], [rule]);
    // Both tuition items get 10% off; hostel is unaffected
    expect(result.items[0].discountsApplied).toHaveLength(1);
    expect(result.items[1].discountsApplied).toHaveLength(1);
    expect(result.items[2].discountsApplied).toHaveLength(0);
    expect(result.totalDiscount).toBe(3_000_000); // 1_500_000 + 1_500_000
  });

  it("FULL_WAIVER on a category zeroes all items in that category", () => {
    const rule = {
      id: "r1",
      name: "Full hostel waiver",
      feeItemId: null,
      feeCategoryId: hostelfCatId,
      discountType: "FULL_WAIVER" as const,
      value: null,
    };
    const result = buildSnapshot([tuitionItem, hostelItem], [rule]);
    expect(result.items[0].netAmount).toBe(15_000_000); // tuition untouched
    expect(result.items[1].netAmount).toBe(0); // hostel fully waived
    expect(result.totalDiscount).toBe(8_000_000);
    expect(result.totalDue).toBe(15_000_000);
  });

  it("FIXED_AMOUNT deducted from the targeted item", () => {
    const rule = {
      id: "r1",
      name: "₦5,000 tuition reduction",
      feeItemId: "item-tuition",
      feeCategoryId: null,
      discountType: "FIXED_AMOUNT" as const,
      value: 500_000, // ₦5,000
    };
    const result = buildSnapshot([tuitionItem], [rule]);
    expect(result.items[0].netAmount).toBe(14_500_000);
    expect(result.totalDiscount).toBe(500_000);
  });

  it("multiple rules are additive — each computed against original amount, NOT a running remainder", () => {
    // Two 40% rules on the same item.
    // Wrong (sequential): 15_000_000 * 40% = 6_000_000 → 9_000_000 * 40% = 3_600_000 → total 9_600_000 discount
    // Correct (additive): 6_000_000 + 6_000_000 = 12_000_000, capped at 15_000_000 → netAmount = 3_000_000
    const rules = [
      { id: "r1", name: "40% A", feeItemId: "item-tuition", feeCategoryId: null, discountType: "PERCENTAGE" as const, value: 4000 },
      { id: "r2", name: "40% B", feeItemId: "item-tuition", feeCategoryId: null, discountType: "PERCENTAGE" as const, value: 4000 },
    ];
    const result = buildSnapshot([tuitionItem], rules);
    // Each rule: 15_000_000 * 4000 / 10000 = 6_000_000
    expect(result.items[0].discountsApplied[0].discountAmount).toBe(6_000_000);
    expect(result.items[0].discountsApplied[1].discountAmount).toBe(6_000_000);
    // Sum = 12_000_000; not capped (< 15_000_000)
    expect(result.items[0].netAmount).toBe(3_000_000);
    expect(result.totalDiscount).toBe(12_000_000);
  });

  it("stacked discounts that exceed item amount are capped — netAmount never goes below zero", () => {
    const rules = [
      { id: "r1", name: "60% A", feeItemId: "item-tuition", feeCategoryId: null, discountType: "PERCENTAGE" as const, value: 6000 },
      { id: "r2", name: "60% B", feeItemId: "item-tuition", feeCategoryId: null, discountType: "PERCENTAGE" as const, value: 6000 },
    ];
    const result = buildSnapshot([tuitionItem], rules);
    // Each: 9_000_000; sum = 18_000_000 > 15_000_000 → capped at 15_000_000
    expect(result.items[0].netAmount).toBe(0);
    expect(result.totalDiscount).toBe(15_000_000);
    expect(result.totalDue).toBe(0);
  });

  it("snapshot preserves feeItemId, categoryName, feeName in items", () => {
    const result = buildSnapshot([tuitionItem], []);
    expect(result.items[0].feeItemId).toBe("item-tuition");
    expect(result.items[0].categoryName).toBe("Tuition");
    expect(result.items[0].feeName).toBe("Tuition Fee");
    expect(result.items[0].amount).toBe(15_000_000);
  });

  it("totalDue = totalAmount − totalDiscount always", () => {
    const rule = {
      id: "r1",
      name: "10%",
      feeItemId: "item-tuition",
      feeCategoryId: null,
      discountType: "PERCENTAGE" as const,
      value: 1000,
    };
    const result = buildSnapshot([tuitionItem, hostelItem], [rule]);
    expect(result.totalDue).toBe(result.totalAmount - result.totalDiscount);
  });

  it("kobo arithmetic — all numbers are integers (no float drift)", () => {
    // 3333 bp on various amounts — verify all results are integers
    const checkRule = {
      id: "r1",
      name: "3333 bp",
      feeItemId: "item-tuition",
      feeCategoryId: null,
      discountType: "PERCENTAGE" as const,
      value: 3333,
    };
    const result = buildSnapshot([tuitionItem, hostelItem], [checkRule]);
    for (const item of result.items) {
      expect(Number.isInteger(item.amount)).toBe(true);
      expect(Number.isInteger(item.netAmount)).toBe(true);
      for (const d of item.discountsApplied) {
        expect(Number.isInteger(d.discountAmount)).toBe(true);
      }
    }
    expect(Number.isInteger(result.totalAmount)).toBe(true);
    expect(Number.isInteger(result.totalDiscount)).toBe(true);
    expect(Number.isInteger(result.totalDue)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Part 2 — integration tests (real DB)
// ─────────────────────────────────────────────────────────────────────────────

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const r = Math.floor(Math.random() * 100_000_000)
    .toString()
    .padStart(8, "0");
  return `+23492${(phoneCounter % 100).toString().padStart(2, "0")}${r}`;
}

function ctx(schoolId: string, userId: string) {
  return { sessionId: "sess", userId, schoolId };
}

const reqCtx = { ipAddress: "127.0.0.1", userAgent: null as string | null };

describe("InvoiceGenerationService (integration)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const auth = new AuthService();
  const svc = new InvoiceGenerationService();
  const schoolIds = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // ── Fixture helpers ────────────────────────────────────────────────────────

  async function makeSchool(suffix: string): Promise<{ schoolId: string; ownerId: string }> {
    const signed = await auth.signupOwner(
      {
        schoolName: `Invoice ${suffix} ${runId}`,
        schoolSlug: `invoice-${suffix}-${runId}`,
        ownerFirstName: "Bisi",
        ownerLastName: "Owner",
        ownerEmail: `invoice-${suffix}-${runId}@example.test`,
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

  async function makeAcademicStructure(
    schoolId: string,
  ): Promise<{
    academicYearId: string;
    termId: string;
    classLevelId: string;
    classArmId: string;
  }> {
    return withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId,
          label: `2025/2026-${runId}`,
          startDate: new Date("2025-09-01"),
          endDate: new Date("2026-07-31"),
        },
        select: { id: true },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "First Term",
          startDate: new Date("2025-09-01"),
          endDate: new Date("2025-12-15"),
        },
        select: { id: true },
      });
      // classLevel is seeded by signupOwner (Phase 1 seed)
      const level = await db.classLevel.findFirst({
        where: { schoolId },
        select: { id: true },
      });
      if (!level) throw new Error("No class level — check signup seed");
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: `Arm-${runId}`, code: `arm-${runId}` },
        select: { id: true },
      });
      return {
        academicYearId: year.id,
        termId: term.id,
        classLevelId: level.id,
        classArmId: arm.id,
      };
    });
  }

  async function enrollStudent(
    schoolId: string,
    studentId: string,
    classArmId: string,
    termId: string,
    academicYearId: string,
  ): Promise<void> {
    await withTenant(schoolId, async (db) => {
      await db.enrollment.create({
        data: {
          schoolId,
          studentId,
          classArmId,
          termId,
          academicYearId,
          status: "ENROLLED",
        },
      });
    });
  }

  async function makeStudent(
    schoolId: string,
    suffix: string,
    name?: { firstName: string; lastName: string },
  ): Promise<string> {
    return withTenant(schoolId, async (db) => {
      const s = await db.student.create({
        data: {
          schoolId,
          admissionNumber: `ADM-INV-${suffix}-${runId}`,
          firstName: name?.firstName ?? "Test",
          lastName: name?.lastName ?? "Student",
          dateOfBirth: new Date("2010-01-01"),
          gender: "MALE",
        },
        select: { id: true },
      });
      return s.id;
    });
  }

  async function makeFeeSetup(
    schoolId: string,
    ownerId: string,
    classLevelId: string,
    termId: string,
  ): Promise<{ catId: string; feeItemId: string }> {
    return withTenant(schoolId, async (db) => {
      const cat = await db.feeCategory.create({
        data: { schoolId, name: `Tuition-${runId}`, createdBy: ownerId },
        select: { id: true },
      });
      const item = await db.feeItem.create({
        data: {
          schoolId,
          categoryId: cat.id,
          name: "Term Tuition",
          amount: 15_000_000, // ₦150,000
          classLevelId, // scoped to this level
          termId,       // scoped to this term
          createdBy: ownerId,
        },
        select: { id: true },
      });
      return { catId: cat.id, feeItemId: item.id };
    });
  }

  // ── generateForArm ─────────────────────────────────────────────────────────

  describe("generateForArm", () => {
    it("commits a composed invoice and its notification together, with one job after retry", async () => {
      const { schoolId, ownerId } = await makeSchool("atomic-message");
      const { academicYearId, termId, classLevelId, classArmId } = await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "atomic-message");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const guardian = await withTenant(schoolId, (db) => db.guardian.create({
        data: { schoolId, firstName: "Fictional", lastName: "Guardian", phone: randomPhone(), relationship: "MOTHER" },
      }));
      const service = new InvoiceGenerationService(undefined, undefined, {
        queueStudentsInTransaction: (db: typeof basePrisma, tenantId: string, eventType: string, eventId: string) =>
          db.notificationDelivery.create({
            data: {
              schoolId: tenantId, eventType, eventId, principalId: guardian.id, principalType: "GUARDIAN",
              channel: "WHATSAPP", dispatchState: "QUEUED",
            },
          }),
      } as never);
      const generate = (db: typeof basePrisma) => service.generateForArmInTransaction(
        ctx(schoolId, ownerId), { termId, classArmId }, reqCtx, db,
      );
      const counts = () => withTenant(schoolId, async (db) => [
        await db.invoice.count({ where: { schoolId } }),
        await db.notificationDelivery.count({ where: { schoolId, eventType: "messaging.invoice-issued" } }),
      ]);

      await expect(withTenant(schoolId, async (db) => {
        expect((await generate(db)).created).toBe(1);
        throw new Error("rollback composed invoice");
      })).rejects.toThrow("rollback composed invoice");
      expect(await counts()).toEqual([0, 0]);
      expect((await withTenant(schoolId, generate)).created).toBe(1);
      expect((await withTenant(schoolId, generate)).created).toBe(0);
      expect(await counts()).toEqual([1, 1]);
    });

    it("creates one ISSUED invoice per enrolled student with correct snapshot", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-happy");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-happy-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      expect(result.created).toBe(1);
      expect(result.skipped).toBe(0);
      expect(result.invoices).toHaveLength(1);

      const inv = result.invoices[0];
      expect(inv.status).toBe("ISSUED");
      expect(inv.studentId).toBe(studentId);
      expect(inv.termId).toBe(termId);
      expect(inv.academicYearId).toBe(academicYearId);
      expect(inv.totalAmount).toBe(15_000_000);
      expect(inv.totalDiscount).toBe(0);
      expect(inv.totalDue).toBe(15_000_000);
      expect(inv.totalPaid).toBe(0);
      expect(inv.items).toHaveLength(1);
      expect(inv.items[0].feeItemId).toBe(feeItemId);
      expect(inv.items[0].amount).toBe(15_000_000);
      expect(inv.items[0].netAmount).toBe(15_000_000);
      expect(inv.items[0].discountsApplied).toHaveLength(0);

      // Verify audit log was written
      const auditRow = await withTenant(schoolId, async (db) =>
        db.auditLog.findFirst({
          where: { schoolId, action: "invoice.issue", entityId: inv.id },
          select: { entityId: true, metadata: true },
        }),
      );
      expect(auditRow).not.toBeNull();
    });

    it("applies an active PERCENTAGE discount rule for the student", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-pct");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-pct-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      // 10% off the fee item for this term
      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "10% scholarship",
            feeItemId,
            duration: "TERM",
            termId,
            discountType: "PERCENTAGE",
            value: 1000, // 1000 bp = 10%
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      const inv = result.invoices[0];
      expect(inv.totalDiscount).toBe(1_500_000); // 10% of ₦150,000
      expect(inv.totalDue).toBe(13_500_000);
      expect(inv.items[0].discountsApplied).toHaveLength(1);
      expect(inv.items[0].discountsApplied[0].discountAmount).toBe(1_500_000);
      expect(inv.items[0].netAmount).toBe(13_500_000);
    });

    it("applies FULL_WAIVER discount — netAmount = 0 for that item (explicitly confirmed ₦0 run)", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-waiver");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-waiver-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "Staff child waiver",
            feeItemId,
            duration: "LIFETIME",
            discountType: "FULL_WAIVER",
            value: null,
            createdBy: ownerId,
          },
        });
      });

      // Every invoice in the run is ₦0, so the run needs the explicit
      // confirmation a genuine full scholarship gets in the dialog.
      await expect(
        svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx),
      ).rejects.toMatchObject({ code: "INVOICE_ALL_ZERO_CONFIRMATION_REQUIRED" });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId, confirmZeroInvoices: true },
        reqCtx,
      );

      const inv = result.invoices[0];
      expect(inv.totalDiscount).toBe(15_000_000);
      expect(inv.totalDue).toBe(0);
      expect(inv.items[0].netAmount).toBe(0);
    });

    it("LIFETIME discount rule applies regardless of termId / academicYearId", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-lifetime");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-lifetime-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "Lifetime 20% discount",
            feeItemId,
            duration: "LIFETIME",
            discountType: "PERCENTAGE",
            value: 2000, // 20%
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      expect(result.invoices[0].totalDiscount).toBe(3_000_000); // 20% of 15_000_000
    });

    it("SESSION discount rule matches academicYearId, not termId", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-session");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-session-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "Session 15%",
            feeItemId,
            duration: "SESSION",
            academicYearId,
            discountType: "PERCENTAGE",
            value: 1500, // 15%
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      expect(result.invoices[0].totalDiscount).toBe(2_250_000); // 15% of 15_000_000
    });

    it("TERM discount rule for a DIFFERENT term is not applied", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-term-miss");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      // Create a second term so we have a different termId
      const otherTermId = await withTenant(schoolId, async (db) => {
        const t = await db.term.create({
          data: {
            schoolId,
            academicYearId,
            sequence: 2,
            name: "Second Term",
            startDate: new Date("2026-01-05"),
            endDate: new Date("2026-04-10"),
          },
          select: { id: true },
        });
        return t.id;
      });

      const studentId = await makeStudent(schoolId, "gen-term-miss-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "10% for SECOND term only",
            feeItemId,
            duration: "TERM",
            termId: otherTermId, // different term
            discountType: "PERCENTAGE",
            value: 1000,
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId }, // first term
        reqCtx,
      );

      // Rule for second term should not apply
      expect(result.invoices[0].totalDiscount).toBe(0);
    });

    it("deactivated discount rule is not applied", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-inactive");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId: _catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-inactive-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId,
            name: "10% (inactive)",
            feeItemId,
            duration: "LIFETIME",
            discountType: "PERCENTAGE",
            value: 1000,
            active: false, // deactivated
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      expect(result.invoices[0].totalDiscount).toBe(0);
    });

    it("fee item with non-matching level scope is excluded", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-scope-level");
      const { academicYearId, termId, classLevelId: _classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);

      // Fee item scoped to a DIFFERENT class level
      const anotherLevelId = await withTenant(schoolId, async (db) => {
        const l = await db.classLevel.create({
          data: { schoolId, name: "JSS2-extra", code: `jss2-extra-${runId}`, stage: "JSS", orderIndex: 99 },
          select: { id: true },
        });
        return l.id;
      });

      await withTenant(schoolId, async (db) => {
        const cat = await db.feeCategory.create({
          data: { schoolId, name: `WrongLevel-${runId}`, createdBy: ownerId },
          select: { id: true },
        });
        await db.feeItem.create({
          data: {
            schoolId,
            categoryId: cat.id,
            name: "JSS2 Tuition",
            amount: 15_000_000,
            classLevelId: anotherLevelId, // scoped to JSS2 — NOT our arm's level
            createdBy: ownerId,
          },
        });
      });

      const studentId = await makeStudent(schoolId, "gen-scope-level-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      // No fee item matches this arm — the run is refused loudly instead
      // of silently creating a ₦0 invoice (30 Dec setup audit), and the
      // refusal is idempotent: retrying creates nothing either.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx),
        ).rejects.toMatchObject({ code: "INVOICE_NO_FEES_SET" });
      }
      const invoiceCount = await withTenant(schoolId, (db) =>
        db.invoice.count({ where: { schoolId } }),
      );
      expect(invoiceCount).toBe(0);

      // Explicit confirmation still allows a genuinely free term.
      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId, confirmZeroInvoices: true },
        reqCtx,
      );
      expect(result.created).toBe(1);
      expect(result.invoices[0].totalAmount).toBe(0);
      expect(result.invoices[0].items).toHaveLength(0);

      // A confirmed re-run is the ordinary idempotent skip, not a refusal.
      const rerun = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );
      expect(rerun).toMatchObject({ created: 0, skipped: 1 });
    });

    it("mixed run: one full waiver among payers needs no ₦0 confirmation", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-mixed-waiver");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const waivedId = await makeStudent(schoolId, "gen-mixed-waived");
      const payerId = await makeStudent(schoolId, "gen-mixed-payer");
      await enrollStudent(schoolId, waivedId, classArmId, termId, academicYearId);
      await enrollStudent(schoolId, payerId, classArmId, termId, academicYearId);
      await withTenant(schoolId, async (db) => {
        await db.discountRule.create({
          data: {
            schoolId,
            studentId: waivedId,
            name: "Full scholarship",
            feeItemId,
            duration: "LIFETIME",
            discountType: "FULL_WAIVER",
            value: null,
            createdBy: ownerId,
          },
        });
      });

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );
      expect(result.created).toBe(2);
      const byStudent = new Map(result.invoices.map((inv) => [inv.studentId, inv.totalDue]));
      expect(byStudent.get(waivedId)).toBe(0);
      expect(byStudent.get(payerId)).toBe(15_000_000);
    });

    it("re-generate skips students who already have an invoice for that term", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-idempotent");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "gen-idempotent-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const first = await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      expect(first.created).toBe(1);

      const second = await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      expect(second.created).toBe(0);
      expect(second.skipped).toBe(1);
      expect(second.invoices).toHaveLength(0);
    });

    it("returns created:0, skipped:0 for an arm with no enrolled students", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-empty");
      const { termId, classLevelId, classArmId } = await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const result = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      expect(result.created).toBe(0);
      expect(result.skipped).toBe(0);
    });

    it("throws NotFoundError when classArmId does not belong to the school", async () => {
      const { schoolId, ownerId } = await makeSchool("gen-wrong-arm");
      const { termId } = await makeAcademicStructure(schoolId);

      await expect(
        svc.generateForArm(
          ctx(schoolId, ownerId),
          { termId, classArmId: "00000000-0000-0000-0000-000000000000" },
          reqCtx,
        ),
      ).rejects.toThrow("Class arm not found.");
    });

    it("cross-tenant: school B cannot see school A invoice via findById", async () => {
      const { schoolId: schoolA, ownerId: ownerA } = await makeSchool("gen-ct-a");
      const { schoolId: schoolB, ownerId: ownerB } = await makeSchool("gen-ct-b");

      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolA);
      await makeFeeSetup(schoolA, ownerA, classLevelId, termId);
      const studentId = await makeStudent(schoolA, "gen-ct-a-s1");
      await enrollStudent(schoolA, studentId, classArmId, termId, academicYearId);

      const result = await svc.generateForArm(ctx(schoolA, ownerA), { termId, classArmId }, reqCtx);
      const invoiceId = result.invoices[0].id;

      // School B tries to read school A's invoice
      await expect(svc.findById(ctx(schoolB, ownerB), invoiceId)).rejects.toThrow("Invoice not found.");
    });
  });

  // ── previewForArm ──────────────────────────────────────────────────────────

  describe("previewForArm", () => {
    it("returns preview lines per enrolled student without persisting invoices", async () => {
      const { schoolId, ownerId } = await makeSchool("preview-happy");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "preview-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const preview = await svc.previewForArm(ctx(schoolId, ownerId), { termId, classArmId });

      expect(preview).toHaveLength(1);
      expect(preview[0].studentId).toBe(studentId);
      expect(preview[0].totalAmount).toBe(15_000_000);
      expect(preview[0].totalDiscount).toBe(0);
      expect(preview[0].totalDue).toBe(15_000_000);
      expect(preview[0].feeItemCount).toBe(1);

      // No invoice should have been created
      const invoices = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        page: 1,
        limit: 10,
      });
      expect(invoices.total).toBe(0);
    });

    // F-34: the review gate's count and naira total are built from these
    // flags. If preview cannot tell which students generation would skip, the
    // dialog overstates both — worst on a re-run, which is exactly when a
    // bursar most needs the number to be true.
    it("flags nobody as already-invoiced before any generation has run", async () => {
      const { schoolId, ownerId } = await makeSchool("preview-flag-fresh");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "preview-flag-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const preview = await svc.previewForArm(ctx(schoolId, ownerId), { termId, classArmId });
      expect(preview[0].alreadyInvoiced).toBe(false);
    });

    it("flags a student as already-invoiced once generation has billed them", async () => {
      const { schoolId, ownerId } = await makeSchool("preview-flag-billed");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const billed = await makeStudent(schoolId, "preview-flag-billed-s1");
      const unbilled = await makeStudent(schoolId, "preview-flag-billed-s2");
      await enrollStudent(schoolId, billed, classArmId, termId, academicYearId);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      // Enrolled only AFTER the run, so this one is still billable.
      await enrollStudent(schoolId, unbilled, classArmId, termId, academicYearId);

      const preview = await svc.previewForArm(ctx(schoolId, ownerId), { termId, classArmId });
      const byId = new Map(preview.map((l) => [l.studentId, l.alreadyInvoiced]));
      expect(byId.get(billed)).toBe(true);
      expect(byId.get(unbilled)).toBe(false);
    });

    it("reissues a cancelled term invoice at current fees, once under concurrency, preserving its history", async () => {
      const { schoolId, ownerId } = await makeSchool("replace-cancelled");
      const { academicYearId, termId, classLevelId, classArmId } = await makeAcademicStructure(schoolId);
      const { catId, feeItemId } = await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "replace-cancelled-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const auth = ctx(schoolId, ownerId);
      const input = { termId, classArmId };
      const original = (await svc.generateForArm(auth, input, reqCtx)).invoices[0]!;
      const portal = new PortalInvoicesService();
      const familyInvoices = () => withTenant(schoolId, (db) => portal.listForStudentInTenant(db, studentId));
      expect((await familyInvoices()).data).toMatchObject([{ id: original.id, status: "ISSUED" }]);
      await svc.cancel(auth, original.id, reqCtx);
      expect((await familyInvoices()).data).toEqual([]);
      await withTenant(schoolId, async (db) => {
        await db.feeItem.update({ where: { id: feeItemId }, data: { amount: 10_000_000 } });
        await db.discountRule.create({ data: {
          schoolId, studentId, name: "Updated scholarship", feeItemId, duration: "TERM", termId,
          discountType: "PERCENTAGE", value: 1000, createdBy: ownerId,
        } });
        await db.feeItem.createMany({ data: [
          { schoolId, categoryId: catId, name: "Books", amount: 50_000, classLevelId, termId, createdBy: ownerId },
          { schoolId, categoryId: catId, name: "Materials", amount: 75_000, classLevelId, termId, createdBy: ownerId },
        ] });
      });
      const [preview] = await svc.previewForArm(auth, input);
      expect(preview).toMatchObject({ alreadyInvoiced: false, feeItemCount: 3, totalDue: 9_125_000 });
      const results = await Promise.all([
        svc.generateForArm(auth, input, reqCtx),
        svc.generateForArm(auth, input, reqCtx),
      ]);
      expect(results.map((result) => result.created).sort()).toEqual([0, 1]);
      const replacement = results.flatMap((result) => result.invoices)[0]!;
      expect(replacement).toMatchObject({ kind: "TERM", sequence: 0, totalDue: preview!.totalDue, totalPaid: 0 });
      expect(replacement.id).not.toBe(original.id);
      expect((await familyInvoices()).data).toMatchObject([{ id: replacement.id, status: "ISSUED" }]);
      expect(await svc.generateForArm(auth, input, reqCtx)).toMatchObject({ created: 0, skipped: 1 });
      expect(await svc.findById(auth, original.id)).toMatchObject({ replacementInvoiceId: replacement.id });
      expect(await svc.findById(auth, replacement.id)).toMatchObject({ replacesInvoiceId: original.id });
      const selection = [original.id, replacement.id];
      expect(await svc.manageLifecycle(auth, selection, "archive", undefined, "127.0.0.1")).toEqual([
        { id: original.id, outcome: "eligible" },
        { id: replacement.id, outcome: "requires_cancelled" },
      ]);
      expect(await svc.manageLifecycle(auth, selection, "archive", "Historic cancelled bill", "127.0.0.1")).toEqual([
        { id: original.id, outcome: "updated" },
        { id: replacement.id, outcome: "requires_cancelled" },
      ]);
      expect(await svc.findById(auth, original.id)).toMatchObject({ status: "CANCELLED", archivedAt: expect.any(Date) });
      expect(await svc.manageLifecycle(auth, [original.id], "restore", "Restore staff access", "127.0.0.1")).toEqual([
        { id: original.id, outcome: "updated" },
      ]);
      expect(await svc.findById(auth, original.id)).toMatchObject({ status: "CANCELLED", archivedAt: null });
      await svc.cancel(auth, replacement.id, reqCtx);
      const latest = await svc.regenerateCancelled(auth, replacement.id, reqCtx);
      expect(latest).toMatchObject({ status: "ISSUED", studentId, totalDue: 9_125_000 });
      expect((await familyInvoices()).data).toMatchObject([{ id: latest.id, status: "ISSUED" }]);
      expect(await svc.findById(auth, replacement.id)).toMatchObject({ replacementInvoiceId: latest.id });
      await expect(svc.regenerateCancelled(auth, replacement.id, reqCtx)).rejects.toThrow();

      const draft = await withTenant(schoolId, (db) => db.invoice.create({
        data: { schoolId, studentId, termId, academicYearId, status: "DRAFT", sequence: 3,
          totalAmount: 0, totalDue: 0, totalDiscount: 0, items: [] },
      }));
      expect(await svc.manageLifecycle(auth, [replacement.id, draft.id], "delete-draft", "Remove unused draft", "127.0.0.1")).toEqual([
        { id: replacement.id, outcome: "requires_unused_draft" },
        { id: draft.id, outcome: "updated" },
      ]);
      await expect(svc.findById(auth, draft.id)).rejects.toThrow();

      await withTenant(schoolId, async (db) => {
        const rows = await db.invoice.findMany({ where: { schoolId, studentId, termId }, orderBy: { sequence: "asc" } });
        expect(rows.map(({ id, sequence, status, totalDue }) => ({ id, sequence, status, totalDue }))).toEqual([
          { id: replacement.id, sequence: -2, status: "CANCELLED", totalDue: 9_125_000 },
          { id: original.id, sequence: -1, status: "CANCELLED", totalDue: 15_000_000 },
          { id: expect.any(String), sequence: 0, status: "ISSUED", totalDue: 9_125_000 },
        ]);
        expect(await db.auditLog.count({ where: { schoolId, entityId: original.id, action: "invoice.cancel" } })).toBe(1);
        expect(await db.auditLog.count({ where: { schoolId, entityId: replacement.id, action: "invoice.issue" } })).toBe(1);
      });
    });

    it("previews and regenerates only cancelled and never-invoiced students in a mixed arm", async () => {
      const { schoolId, ownerId } = await makeSchool("replace-mixed");
      const { academicYearId, termId, classLevelId, classArmId } = await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const auth = ctx(schoolId, ownerId);
      const input = { termId, classArmId };
      const [unpaid, partial, paid, refunded, cancelled, fresh] = await Promise.all([
        makeStudent(schoolId, "replace-mixed-unpaid"),
        makeStudent(schoolId, "replace-mixed-partial"),
        makeStudent(schoolId, "replace-mixed-paid"),
        makeStudent(schoolId, "replace-mixed-refunded"),
        makeStudent(schoolId, "replace-mixed-cancelled"),
        makeStudent(schoolId, "replace-mixed-new"),
      ]);
      for (const studentId of [unpaid, partial, paid, refunded, cancelled]) {
        await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      }
      const initial = await svc.generateForArm(auth, input, reqCtx);
      const invoices = new Map(initial.invoices.map((invoice) => [invoice.studentId, invoice]));
      await svc.cancel(auth, invoices.get(cancelled)!.id, reqCtx);
      await enrollStudent(schoolId, fresh, classArmId, termId, academicYearId);
      await withTenant(schoolId, async (db) => {
        await db.invoice.update({ where: { id: invoices.get(partial)!.id }, data: { status: "PARTIALLY_PAID", totalPaid: 5_000 } });
        await db.invoice.update({ where: { id: invoices.get(paid)!.id }, data: { status: "PAID", totalPaid: 15_000_000 } });
        await db.invoice.update({ where: { id: invoices.get(refunded)!.id }, data: { status: "REFUNDED" } });
      });

      const preview = await svc.previewForArm(auth, input);
      expect(new Set(preview.filter((row) => row.alreadyInvoiced).map((row) => row.studentId)))
        .toEqual(new Set([unpaid, partial, paid, refunded]));
      const run = await svc.generateForArm(auth, input, reqCtx);
      expect(run).toMatchObject({ created: 2, skipped: 4 });
      expect(new Set(run.invoices.map((invoice) => invoice.studentId))).toEqual(new Set([cancelled, fresh]));
      const foreign = await makeSchool("replace-mixed-foreign");
      const visible = await withTenant(foreign.schoolId, (db) => db.invoice.count({ where: { id: { in: run.invoices.map((invoice) => invoice.id) } } }));
      expect(visible).toBe(0);
    });

    it("archived cancelled invoice is restore-first across preview, arm generation and individual regeneration (PR #605 finding 2)", async () => {
      const { schoolId, ownerId } = await makeSchool("archived-restore-first");
      const { academicYearId, termId, classLevelId, classArmId } = await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const auth = ctx(schoolId, ownerId);
      const input = { termId, classArmId };
      const studentId = await makeStudent(schoolId, "archived-restore-first-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const original = (await svc.generateForArm(auth, input, reqCtx)).invoices[0]!;
      await svc.cancel(auth, original.id, reqCtx);
      expect(await svc.manageLifecycle(auth, [original.id], "archive", "Historical record", "127.0.0.1"))
        .toEqual([{ id: original.id, outcome: "updated" }]);

      // Arm preview + generation exclude the archived slot; the archived
      // record itself is preserved untouched at sequence 0.
      const [preview] = await svc.previewForArm(auth, input);
      expect(preview).toMatchObject({ studentId, alreadyInvoiced: true });
      expect(await svc.generateForArm(auth, input, reqCtx)).toMatchObject({ created: 0, skipped: 1 });
      // Individual regeneration is refused until restoration.
      const regenPreview = await svc.previewRegenerateCancelled(auth, original.id);
      expect(regenPreview.blockers).toContain("INVOICE_ARCHIVED_RESTORE_FIRST");
      await expect(svc.regenerateCancelled(auth, original.id, reqCtx))
        .rejects.toMatchObject({ code: "INVOICE_REPLACEMENT_INELIGIBLE" });
      let rows = await withTenant(schoolId, (db) => db.invoice.findMany({ where: { schoolId, studentId, termId } }));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: original.id, sequence: 0, status: "CANCELLED", totalDue: 15_000_000, totalPaid: 0 });
      expect(rows[0]!.archivedAt).not.toBeNull();

      // Archive wins a deterministic race: a holder transaction archives
      // (uncommitted) while regeneration runs; the final re-key UPDATE
      // (archived_at IS NULL) blocks on the row lock, then matches nothing.
      expect(await svc.manageLifecycle(auth, [original.id], "restore", "Restore for race", "127.0.0.1"))
        .toEqual([{ id: original.id, outcome: "updated" }]);
      let releaseHolder!: () => void;
      let holderEntered!: () => void;
      const gate = new Promise<void>((r) => { releaseHolder = r; });
      const entered = new Promise<void>((r) => { holderEntered = r; });
      const holder = withTenant(schoolId, async (db) => {
        await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${original.id} FOR UPDATE`;
        await db.invoice.update({ where: { id: original.id }, data: { archivedAt: new Date() } });
        holderEntered();
        await gate;
      });
      await entered;
      const regenAttempt = svc.regenerateCancelled(auth, original.id, reqCtx);
      // Wait until regeneration is genuinely blocked on the row lock.
      for (let i = 0; i < 100; i += 1) {
        const [{ c }] = await basePrisma.$queryRaw<{ c: number }[]>`
          SELECT count(*)::int AS c FROM pg_stat_activity
          WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        if (c > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      releaseHolder();
      await holder;
      await expect(regenAttempt).rejects.toMatchObject({ code: "INVOICE_REPLACEMENT_CHANGED" });
      rows = await withTenant(schoolId, (db) => db.invoice.findMany({ where: { schoolId, studentId, termId } }));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: original.id, sequence: 0, status: "CANCELLED" });
      expect(rows[0]!.archivedAt).not.toBeNull();

      // Restoration followed by authorised regeneration succeeds exactly
      // once; the original is preserved as history, no duplicate charge.
      expect(await svc.manageLifecycle(auth, [original.id], "restore", "Restore to regenerate", "127.0.0.1"))
        .toEqual([{ id: original.id, outcome: "updated" }]);
      const replacement = await svc.regenerateCancelled(auth, original.id, reqCtx);
      expect(replacement).toMatchObject({ status: "ISSUED", sequence: 0, totalDue: 15_000_000, totalPaid: 0 });
      expect(await svc.generateForArm(auth, input, reqCtx)).toMatchObject({ created: 0, skipped: 1 });
      rows = await withTenant(schoolId, (db) => db.invoice.findMany({
        where: { schoolId, studentId, termId }, orderBy: { sequence: "asc" },
      }));
      expect(rows.map(({ id, sequence, status, totalDue }) => ({ id, sequence, status, totalDue }))).toEqual([
        { id: original.id, sequence: -1, status: "CANCELLED", totalDue: 15_000_000 },
        { id: replacement.id, sequence: 0, status: "ISSUED", totalDue: 15_000_000 },
      ]);

      // Regeneration vs archive concurrently: exactly one consistent final
      // state — a live replacement with the original as history, or the
      // archived original still holding sequence 0. Never both, never a
      // duplicate sequence-0 invoice.
      const student2 = await makeStudent(schoolId, "archived-restore-first-s2");
      await enrollStudent(schoolId, student2, classArmId, termId, academicYearId);
      const second = (await svc.generateForArm(auth, input, reqCtx)).invoices
        .find((invoice) => invoice.studentId === student2)!;
      await svc.cancel(auth, second.id, reqCtx);
      await Promise.allSettled([
        svc.regenerateCancelled(auth, second.id, reqCtx),
        svc.manageLifecycle(auth, [second.id], "archive", "Concurrent archive", "127.0.0.1"),
      ]);
      const secondRows = await withTenant(schoolId, (db) => db.invoice.findMany({
        where: { schoolId, studentId: student2, termId }, orderBy: { sequence: "asc" },
      }));
      const seq0 = secondRows.filter((row) => row.sequence === 0);
      expect(seq0).toHaveLength(1);
      if (seq0[0]!.status === "ISSUED") {
        expect(secondRows).toHaveLength(2);
        expect(secondRows[0]).toMatchObject({ id: second.id, sequence: -1, status: "CANCELLED" });
      } else {
        expect(secondRows).toHaveLength(1);
        expect(seq0[0]).toMatchObject({ id: second.id, status: "CANCELLED" });
        expect(seq0[0]!.archivedAt).not.toBeNull();
      }
    });
  });

  // ── cancel ─────────────────────────────────────────────────────────────────

  describe("cancel", () => {
    it("cancels an ISSUED invoice", async () => {
      const { schoolId, ownerId } = await makeSchool("cancel-issued");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "cancel-issued-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const { invoices } = await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      const invoiceId = invoices[0].id;

      const cancelled = await svc.cancel(ctx(schoolId, ownerId), invoiceId, reqCtx);
      expect(cancelled.status).toBe("CANCELLED");

      const auditRow = await withTenant(schoolId, async (db) =>
        db.auditLog.findFirst({
          where: { schoolId, action: "invoice.cancel", entityId: invoiceId },
          select: { entityId: true },
        }),
      );
      expect(auditRow).not.toBeNull();
    });

    it("rejects cancel of an already-cancelled invoice with ConflictError", async () => {
      const { schoolId, ownerId } = await makeSchool("cancel-dupe");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const studentId = await makeStudent(schoolId, "cancel-dupe-s1");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const { invoices } = await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      const invoiceId = invoices[0].id;

      await svc.cancel(ctx(schoolId, ownerId), invoiceId, reqCtx);

      await expect(svc.cancel(ctx(schoolId, ownerId), invoiceId, reqCtx)).rejects.toMatchObject({
        code: "INVOICE_ALREADY_CANCELLED",
      });
    });

    it("throws NotFoundError for non-existent invoice id", async () => {
      const { schoolId, ownerId } = await makeSchool("cancel-notfound");
      await expect(
        svc.cancel(ctx(schoolId, ownerId), "00000000-0000-0000-0000-000000000000", reqCtx),
      ).rejects.toThrow("Invoice not found.");
    });
  });

  // ── findAll / findById ─────────────────────────────────────────────────────

  describe("findAll", () => {
    it("filters by termId and paginates correctly", async () => {
      const { schoolId, ownerId } = await makeSchool("list-filter");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const s1 = await makeStudent(schoolId, "list-filter-s1");
      const s2 = await makeStudent(schoolId, "list-filter-s2");
      await enrollStudent(schoolId, s1, classArmId, termId, academicYearId);
      await enrollStudent(schoolId, s2, classArmId, termId, academicYearId);

      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);

      const page1 = await svc.findAll(ctx(schoolId, ownerId), { termId, page: 1, limit: 1 });
      expect(page1.total).toBe(2);
      expect(page1.data).toHaveLength(1);

      const page2 = await svc.findAll(ctx(schoolId, ownerId), { termId, page: 2, limit: 1 });
      expect(page2.data).toHaveLength(1);
    });

    // Record payment (2026-10-30): a bursar finds a student's bills by name or
    // admission number, holding invoice.read but not student.read.
    it("search finds a student's bills by name or admission number, and unpaid keeps payable ones", async () => {
      const { schoolId, ownerId } = await makeSchool("list-search");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const ada = await makeStudent(schoolId, "search-ada", { firstName: "Adaeze", lastName: "Okafor" });
      const bayo = await makeStudent(schoolId, "search-bayo", { firstName: "Adebayo", lastName: "Okafor" });
      await enrollStudent(schoolId, ada, classArmId, termId, academicYearId);
      await enrollStudent(schoolId, bayo, classArmId, termId, academicYearId);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);

      const byName = await svc.findAll(ctx(schoolId, ownerId), { search: "adaeze oka", page: 1, limit: 10 });
      expect(byName.data.map((i) => i.studentId)).toEqual([ada]);

      const byAdmission = await svc.findAll(ctx(schoolId, ownerId), {
        search: `search-bayo-${runId}`,
        page: 1,
        limit: 10,
      });
      expect(byAdmission.data.map((i) => i.studentId)).toEqual([bayo]);

      // Siblings share a surname: searching it returns both.
      const shared = await svc.findAll(ctx(schoolId, ownerId), { search: "okafor", page: 1, limit: 10 });
      expect(new Set(shared.data.map((i) => i.studentId))).toEqual(new Set([ada, bayo]));

      const none = await svc.findAll(ctx(schoolId, ownerId), { search: "zzqx", page: 1, limit: 10 });
      expect(none.total).toBe(0);

      // Cancel Ada's bill: unpaid no longer returns it, the plain search still does.
      const adaInvoiceId = byName.data[0]!.id;
      await svc.cancel(ctx(schoolId, ownerId), adaInvoiceId, reqCtx);
      const unpaid = await svc.findAll(ctx(schoolId, ownerId), {
        search: "adaeze",
        unpaid: "true",
        page: 1,
        limit: 10,
      });
      expect(unpaid.total).toBe(0);
      const all = await svc.findAll(ctx(schoolId, ownerId), { search: "adaeze", page: 1, limit: 10 });
      expect(all.total).toBe(1);
    });

    it("search never reaches another school's students", async () => {
      const a = await makeSchool("list-search-a");
      const b = await makeSchool("list-search-b");
      const sa = await makeAcademicStructure(a.schoolId);
      await makeFeeSetup(a.schoolId, a.ownerId, sa.classLevelId, sa.termId);
      const other = await makeStudent(a.schoolId, "search-other", { firstName: "Chiamaka", lastName: "Eze" });
      await enrollStudent(a.schoolId, other, sa.classArmId, sa.termId, sa.academicYearId);
      await svc.generateForArm(ctx(a.schoolId, a.ownerId), { termId: sa.termId, classArmId: sa.classArmId }, reqCtx);

      const fromB = await svc.findAll(ctx(b.schoolId, b.ownerId), { search: "chiamaka", page: 1, limit: 10 });
      expect(fromB.total).toBe(0);
      const fromA = await svc.findAll(ctx(a.schoolId, a.ownerId), { search: "chiamaka", page: 1, limit: 10 });
      expect(fromA.total).toBe(1);
    });

    it("filters invoices to the selected class arm instead of silently returning the whole term", async () => {
      const { schoolId, ownerId } = await makeSchool("list-arm-filter");
      const { academicYearId, termId, classLevelId, classArmId: armAId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      const armBId = await withTenant(schoolId, async (db) => {
        const arm = await db.classArm.create({
          data: {
            schoolId,
            classLevelId,
            name: `Arm-B-${runId}`,
            code: `arm-b-${runId}`,
          },
          select: { id: true },
        });
        return arm.id;
      });
      const studentA = await makeStudent(schoolId, "list-arm-a");
      const studentB = await makeStudent(schoolId, "list-arm-b");
      await enrollStudent(schoolId, studentA, armAId, termId, academicYearId);
      await enrollStudent(schoolId, studentB, armBId, termId, academicYearId);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId: armAId }, reqCtx);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId: armBId }, reqCtx);

      const unfiltered = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        page: 1,
        limit: 50,
      });
      const filtered = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        classArmId: armAId,
        page: 1,
        limit: 50,
      });

      expect(unfiltered.total).toBe(2); // control: both invoices genuinely exist
      expect(filtered.total).toBe(1);
      expect(filtered.data.map((invoice) => invoice.studentId)).toEqual([studentA]);
    });

    it("returns no invoices for another tenant's class arm", async () => {
      const { schoolId: schoolA, ownerId: ownerA } = await makeSchool("list-arm-tenant-a");
      const structureA = await makeAcademicStructure(schoolA);
      await makeFeeSetup(schoolA, ownerA, structureA.classLevelId, structureA.termId);
      const studentA = await makeStudent(schoolA, "list-arm-tenant-a");
      await enrollStudent(
        schoolA,
        studentA,
        structureA.classArmId,
        structureA.termId,
        structureA.academicYearId,
      );
      await svc.generateForArm(
        ctx(schoolA, ownerA),
        { termId: structureA.termId, classArmId: structureA.classArmId },
        reqCtx,
      );

      const { schoolId: schoolB } = await makeSchool("list-arm-tenant-b");
      const structureB = await makeAcademicStructure(schoolB);
      const result = await svc.findAll(ctx(schoolA, ownerA), {
        termId: structureA.termId,
        classArmId: structureB.classArmId,
        page: 1,
        limit: 50,
      });

      expect(result).toMatchObject({ data: [], total: 0 });
    });

    // The finance dashboard's "Detailed ledger view" deep-links here with
    // ?termId=. These two pin what that link promises: the list really is
    // narrowed to that term, and a term id from another school narrows to
    // nothing rather than being ignored. Before these, every findAll call in
    // this suite passed a termId but none checked that ANOTHER term's
    // invoices were excluded — an ignored termId would have passed them all.
    it("filters invoices to the selected term instead of silently returning every term", async () => {
      const { schoolId, ownerId } = await makeSchool("list-term-filter");
      const { academicYearId, termId: term1Id, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      const { catId } = await makeFeeSetup(schoolId, ownerId, classLevelId, term1Id);

      const term2Id = await withTenant(schoolId, async (db) => {
        const term = await db.term.create({
          data: {
            schoolId,
            academicYearId,
            sequence: 2,
            name: "Second Term",
            startDate: new Date("2026-01-05"),
            endDate: new Date("2026-04-10"),
          },
          select: { id: true },
        });
        await db.feeItem.create({
          data: {
            schoolId,
            categoryId: catId,
            name: "Term Tuition",
            amount: 15_000_000,
            classLevelId,
            termId: term.id,
            createdBy: ownerId,
          },
        });
        return term.id;
      });

      const studentT1 = await makeStudent(schoolId, "list-term-1");
      const studentT2 = await makeStudent(schoolId, "list-term-2");
      await enrollStudent(schoolId, studentT1, classArmId, term1Id, academicYearId);
      await enrollStudent(schoolId, studentT2, classArmId, term2Id, academicYearId);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId: term1Id, classArmId }, reqCtx);
      await svc.generateForArm(ctx(schoolId, ownerId), { termId: term2Id, classArmId }, reqCtx);

      const unfiltered = await svc.findAll(ctx(schoolId, ownerId), { page: 1, limit: 50 });
      const term1 = await svc.findAll(ctx(schoolId, ownerId), { termId: term1Id, page: 1, limit: 50 });
      const term2 = await svc.findAll(ctx(schoolId, ownerId), { termId: term2Id, page: 1, limit: 50 });

      expect(unfiltered.total).toBe(2); // control: an invoice genuinely exists in each term
      expect(term1.total).toBe(1);
      expect(term1.data.map((i) => [i.studentId, i.termId])).toEqual([[studentT1, term1Id]]);
      expect(term2.total).toBe(1);
      expect(term2.data.map((i) => [i.studentId, i.termId])).toEqual([[studentT2, term2Id]]);
    });

    it("returns no invoices for another tenant's term", async () => {
      const { schoolId: schoolA, ownerId: ownerA } = await makeSchool("list-term-tenant-a");
      const structureA = await makeAcademicStructure(schoolA);
      await makeFeeSetup(schoolA, ownerA, structureA.classLevelId, structureA.termId);
      const studentA = await makeStudent(schoolA, "list-term-tenant-a");
      await enrollStudent(schoolA, studentA, structureA.classArmId, structureA.termId, structureA.academicYearId);
      await svc.generateForArm(
        ctx(schoolA, ownerA),
        { termId: structureA.termId, classArmId: structureA.classArmId },
        reqCtx,
      );

      const { schoolId: schoolB } = await makeSchool("list-term-tenant-b");
      const structureB = await makeAcademicStructure(schoolB);

      // Control: school A's own term does return its invoice.
      const own = await svc.findAll(ctx(schoolA, ownerA), { termId: structureA.termId, page: 1, limit: 50 });
      expect(own.total).toBe(1);

      const foreign = await svc.findAll(ctx(schoolA, ownerA), { termId: structureB.termId, page: 1, limit: 50 });
      expect(foreign).toMatchObject({ data: [], total: 0 });
    });

    it("keeps an issued invoice in its original arm after the enrollment is transferred", async () => {
      const { schoolId, ownerId } = await makeSchool("invoice-arm-snapshot-transfer");
      const { academicYearId, termId, classLevelId, classArmId: originalArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const newArmId = await withTenant(schoolId, async (db) => {
        const arm = await db.classArm.create({
          data: {
            schoolId,
            classLevelId,
            name: `Transferred-${runId}`,
            code: `transferred-${runId}`,
          },
          select: { id: true },
        });
        return arm.id;
      });
      const studentId = await makeStudent(schoolId, "invoice-arm-snapshot-transfer");
      await enrollStudent(schoolId, studentId, originalArmId, termId, academicYearId);

      const generated = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId: originalArmId },
        reqCtx,
      );
      expect(generated.invoices[0].classArmId).toBe(originalArmId);

      await withTenant(schoolId, (db) =>
        db.enrollment.update({
          where: { schoolId_studentId_termId: { schoolId, studentId, termId } },
          data: { classArmId: newArmId },
        }),
      );

      const originalArm = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        classArmId: originalArmId,
        page: 1,
        limit: 50,
      });
      const transferredArm = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        classArmId: newArmId,
        page: 1,
        limit: 50,
      });

      expect(originalArm.data.map((invoice) => invoice.id)).toEqual([
        generated.invoices[0].id,
      ]);
      expect(transferredArm).toMatchObject({ data: [], total: 0 });
    });
  });

  describe("findById", () => {
    it("resolves the issuer name inside the invoice tenant instead of exposing a raw user UUID", async () => {
      const { schoolId, ownerId } = await makeSchool("detail-issuer-name");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "detail-issuer-name");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const generated = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );

      const invoice = await svc.findById(ctx(schoolId, ownerId), generated.invoices[0].id);

      expect(invoice.issuedBy).toBe(ownerId); // attribution remains intact internally
      expect(invoice.issuedByName).toBe("Bisi Owner");
      expect(invoice.issuedByName).not.toContain(ownerId);
    });
  });

  // ── Student identity on the read surfaces ────────────────────────────────
  // The bursar-facing list identifies a child by name and admission number,
  // never by the raw studentId UUID. Same contract issuedByName established
  // one describe block up; these tests are what stop a future refactor from
  // dropping the resolution and letting the UI fall back to an id.
  describe("student identity resolution", () => {
    it("resolves student name and admission number on every findAll row, for a multi-student page", async () => {
      const { schoolId, ownerId } = await makeSchool("identity-list");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);

      // Realistic Nigerian names, including a long one — the same rows the
      // web layout is checked against.
      const roster = [
        { suffix: "identity-a", firstName: "Adaeze", lastName: "Okonkwo" },
        { suffix: "identity-b", firstName: "Oluwaseun", lastName: "Adebayo-Ogundimu" },
        { suffix: "identity-c", firstName: "Ibrahim", lastName: "Danjuma" },
      ];
      for (const person of roster) {
        const studentId = await makeStudent(schoolId, person.suffix, person);
        await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      }

      await svc.generateForArm(ctx(schoolId, ownerId), { termId, classArmId }, reqCtx);
      const page = await svc.findAll(ctx(schoolId, ownerId), {
        termId,
        classArmId,
        page: 1,
        limit: 50,
      });

      expect(page.data).toHaveLength(3);
      expect(page.data.map((i) => i.studentName).sort()).toEqual([
        "Adaeze Okonkwo",
        "Ibrahim Danjuma",
        "Oluwaseun Adebayo-Ogundimu",
      ]);
      for (const invoice of page.data) {
        expect(invoice.studentName).not.toBeNull();
        expect(invoice.admissionNumber).toMatch(/^ADM-INV-identity-/);
        // The identity must never be the id wearing a different field name.
        expect(invoice.studentName).not.toContain(invoice.studentId);
        expect(invoice.admissionNumber).not.toContain(invoice.studentId);
      }
    });

    it("resolves student identity on findById, previewForArm and cancel", async () => {
      const { schoolId, ownerId } = await makeSchool("identity-surfaces");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "identity-surfaces", {
        firstName: "Chiamaka",
        lastName: "Eze",
      });
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);

      const previews = await svc.previewForArm(ctx(schoolId, ownerId), { termId, classArmId });
      expect(previews[0].studentName).toBe("Chiamaka Eze");
      expect(previews[0].admissionNumber).toBe(`ADM-INV-identity-surfaces-${runId}`);

      const generated = await svc.generateForArm(
        ctx(schoolId, ownerId),
        { termId, classArmId },
        reqCtx,
      );
      expect(generated.invoices[0].studentName).toBe("Chiamaka Eze");

      const detail = await svc.findById(ctx(schoolId, ownerId), generated.invoices[0].id);
      expect(detail.studentName).toBe("Chiamaka Eze");

      // The cancel response is what the UI re-renders the row from — if it
      // lost the name, a cancelled row would silently degrade to a UUID.
      const cancelled = await svc.cancel(ctx(schoolId, ownerId), detail.id, reqCtx);
      expect(cancelled.status).toBe("CANCELLED");
      expect(cancelled.studentName).toBe("Chiamaka Eze");
      expect(cancelled.admissionNumber).toBe(`ADM-INV-identity-surfaces-${runId}`);
    });

    it("does not leak a student name across tenants", async () => {
      const { schoolId: schoolA, ownerId: ownerA } = await makeSchool("identity-ct-a");
      const { schoolId: schoolB, ownerId: ownerB } = await makeSchool("identity-ct-b");
      const structureA = await makeAcademicStructure(schoolA);
      await makeFeeSetup(schoolA, ownerA, structureA.classLevelId, structureA.termId);
      const studentA = await makeStudent(schoolA, "identity-ct-a", {
        firstName: "Ngozi",
        lastName: "Balogun",
      });
      await enrollStudent(
        schoolA,
        studentA,
        structureA.classArmId,
        structureA.termId,
        structureA.academicYearId,
      );
      await svc.generateForArm(
        ctx(schoolA, ownerA),
        { termId: structureA.termId, classArmId: structureA.classArmId },
        reqCtx,
      );

      const asB = await svc.findAll(ctx(schoolB, ownerB), { page: 1, limit: 50 });
      expect(asB.data).toHaveLength(0);
      expect(JSON.stringify(asB)).not.toContain("Ngozi");
    });
  });

  describe("legacy invoice arm backfill", () => {
    it("plans, applies and exactly audits a provable legacy row", async () => {
      const { schoolId, ownerId } = await makeSchool("invoice-arm-backfill");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "invoice-arm-backfill");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const generated = await svc.generateForArm(
        ctx(schoolId, ownerId), { termId, classArmId }, reqCtx,
      );
      await withTenant(schoolId, (db) =>
        db.invoice.update({ where: { id: generated.invoices[0].id }, data: { classArmId: null } }),
      );

      await withTenant(schoolId, async (db) => {
        const plan = await planInvoiceArmBackfill(db, schoolId);
        expect(plan).toMatchObject({
          legacyInvoiceCount: 1,
          candidates: [{ invoiceId: generated.invoices[0].id, classArmId }],
          unresolved: [],
          candidateCountByArm: { [classArmId]: 1 },
        });
        expect(await applyInvoiceArmBackfill(db, schoolId, ownerId, plan)).toBe(1);
      });

      const proof = await withTenant(schoolId, async (db) => ({
        invoice: await db.invoice.findUnique({ where: { id: generated.invoices[0].id } }),
        audits: await db.auditLog.findMany({
          where: { schoolId, action: "invoice-arm.backfilled" },
        }),
      }));
      expect(proof.invoice?.classArmId).toBe(classArmId);
      expect(proof.audits).toHaveLength(1);
      expect(proof.audits[0].userId).toBe(ownerId);
      expect(proof.audits[0].metadata).toMatchObject({ updatedCount: 1, unresolvedCount: 0 });
    });

    it("leaves a post-issuance arm change unresolved instead of guessing", async () => {
      const { schoolId, ownerId } = await makeSchool("invoice-arm-backfill-ambiguous");
      const { academicYearId, termId, classLevelId, classArmId } =
        await makeAcademicStructure(schoolId);
      await makeFeeSetup(schoolId, ownerId, classLevelId, termId);
      const studentId = await makeStudent(schoolId, "invoice-arm-backfill-ambiguous");
      await enrollStudent(schoolId, studentId, classArmId, termId, academicYearId);
      const generated = await svc.generateForArm(
        ctx(schoolId, ownerId), { termId, classArmId }, reqCtx,
      );

      const plan = await withTenant(schoolId, async (db) => {
        const enrollment = await db.enrollment.findUniqueOrThrow({
          where: { schoolId_studentId_termId: { schoolId, studentId, termId } },
        });
        await db.invoice.update({
          where: { id: generated.invoices[0].id }, data: { classArmId: null },
        });
        await db.auditLog.create({
          data: {
            schoolId,
            userId: ownerId,
            action: "enrollment.update",
            entityType: "enrollment",
            entityId: enrollment.id,
            metadata: { previousArmId: classArmId, changed: ["classArm"] },
          },
        });
        return planInvoiceArmBackfill(db, schoolId);
      });

      expect(plan.candidates).toEqual([]);
      expect(plan.unresolved).toEqual([{
        invoiceId: generated.invoices[0].id,
        reason: "ARM_CHANGED_AFTER_INVOICE",
      }]);
    });
  });
});
