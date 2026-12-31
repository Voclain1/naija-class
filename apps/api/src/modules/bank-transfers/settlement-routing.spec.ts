import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { evaluateAvailability } from "./bank-transfer-availability.js";
import { settlementForInvoice, settlementForStudent } from "./settlement-routing.js";

// Section settlement routing (docs/modules/section-settlement-routing.md) —
// real Postgres, real RLS. The properties pinned here are the money ones:
// a Secondary invoice resolves to the Secondary account, a Primary invoice
// to the Nursery/Primary account, an incomplete section row fails closed
// (never falls back to the other account), no section row keeps today's
// school-level routing, and another tenant cannot see the rows at all.

describe("section settlement routing (integration)", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const schoolIds: string[] = [];
  let schoolId: string;
  let otherSchoolId: string;
  let primaryInvoiceId: string;
  let secondaryInvoiceId: string;
  let secondaryStudentId: string;

  beforeAll(async () => {
    const school = await basePrisma.school.create({
      data: {
        name: `Section Routing ${runId}`,
        slug: `section-routing-${runId}`,
        status: "ACTIVE",
        bankName: "School Level Bank",
        bankAccountName: "School Level Account",
        bankAccountNumber: "1111111111",
        bankDetailsEnabled: true,
        directBankTransferEnabled: true,
        paystackSubaccountCode: "ACCT_school_level",
        paystackSplitCode: "SPL_school_level",
        paystackPaymentsEnabled: true,
      },
      select: { id: true },
    });
    schoolId = school.id;
    schoolIds.push(schoolId);
    const other = await basePrisma.school.create({
      data: { name: `Section Other ${runId}`, slug: `section-other-${runId}`, status: "ACTIVE" },
      select: { id: true },
    });
    otherSchoolId = other.id;
    schoolIds.push(otherSchoolId);

    await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: {
          schoolId,
          label: "2026/2027",
          startDate: new Date("2026-09-01"),
          endDate: new Date("2027-07-31"),
          isCurrent: true,
        },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 2,
          name: "Second Term",
          startDate: new Date("2027-01-04"),
          endDate: new Date("2027-04-16"),
          isCurrent: true,
        },
      });
      const mkArm = async (name: string, code: string, stage: "PRIMARY" | "JSS", orderIndex: number) => {
        const level = await db.classLevel.create({
          data: { schoolId, name, code, stage, orderIndex },
        });
        return db.classArm.create({
          data: { schoolId, classLevelId: level.id, name, code: `${code}-a` },
        });
      };
      const primaryArm = await mkArm("Primary 4", "pri4", "PRIMARY", 8);
      const secondaryArm = await mkArm("JSS 2", "jss2", "JSS", 12);
      const mkInvoice = async (label: string, armId: string) => {
        const student = await db.student.create({
          data: {
            schoolId,
            admissionNumber: `ADM-SR-${label}-${runId}`,
            firstName: "Section",
            lastName: label,
            dateOfBirth: new Date("2014-01-01"),
            gender: "FEMALE",
          },
        });
        await db.enrollment.create({
          data: {
            schoolId,
            studentId: student.id,
            termId: term.id,
            academicYearId: year.id,
            classArmId: armId,
          },
        });
        const invoice = await db.invoice.create({
          data: {
            schoolId,
            studentId: student.id,
            termId: term.id,
            academicYearId: year.id,
            classArmId: armId,
            status: "ISSUED",
            items: [],
            totalAmount: 100_000,
            totalDiscount: 0,
            totalDue: 100_000,
          },
        });
        return { studentId: student.id, invoiceId: invoice.id };
      };
      primaryInvoiceId = (await mkInvoice("Primary", primaryArm.id)).invoiceId;
      const secondary = await mkInvoice("Secondary", secondaryArm.id);
      secondaryInvoiceId = secondary.invoiceId;
      secondaryStudentId = secondary.studentId;

      await db.schoolSettlementAccount.createMany({
        data: [
          {
            schoolId,
            section: "NURSERY_PRIMARY",
            bankName: "Access Bank",
            bankAccountName: "Nursery Primary Account",
            bankAccountNumber: "2222222222",
            bankDetailsEnabled: true,
            paystackSubaccountCode: "ACCT_primary",
            paystackSplitCode: "SPL_primary",
            paystackPaymentsEnabled: true,
          },
          {
            schoolId,
            section: "SECONDARY",
            bankName: "Zenith Bank",
            bankAccountName: "Secondary Account",
            bankAccountNumber: "3333333333",
            bankDetailsEnabled: true,
            paystackSubaccountCode: "ACCT_secondary",
            paystackSplitCode: "SPL_secondary",
            paystackPaymentsEnabled: true,
          },
        ],
      });
    });
  });

  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  it("routes each invoice to its own section's account and subaccount", async () => {
    const primary = await withTenant(schoolId, (db) =>
      settlementForInvoice(db, schoolId, primaryInvoiceId),
    );
    expect(primary.source).toBe("SECTION");
    expect(primary.section).toBe("NURSERY_PRIMARY");
    expect(primary.transfer.bankAccountNumber).toBe("2222222222");
    expect(primary.paystack.subaccountCode).toBe("ACCT_primary");

    const secondary = await withTenant(schoolId, (db) =>
      settlementForInvoice(db, schoolId, secondaryInvoiceId),
    );
    expect(secondary.source).toBe("SECTION");
    expect(secondary.section).toBe("SECONDARY");
    expect(secondary.transfer.bankAccountNumber).toBe("3333333333");
    expect(secondary.paystack.subaccountCode).toBe("ACCT_secondary");
    expect(secondary.paystack.splitCode).toBe("SPL_secondary");
  });

  it("routes a student (wallet/collection) by their enrollment", async () => {
    const routed = await withTenant(schoolId, (db) =>
      settlementForStudent(db, schoolId, secondaryStudentId),
    );
    expect(routed.section).toBe("SECONDARY");
    expect(routed.transfer.bankAccountNumber).toBe("3333333333");
  });

  it("fails closed: an incomplete section row never falls back to another account", async () => {
    await withTenant(schoolId, (db) =>
      db.schoolSettlementAccount.update({
        where: { schoolId_section: { schoolId, section: "SECONDARY" } },
        data: { bankAccountNumber: null, paystackPaymentsEnabled: false, paystackSubaccountCode: null },
      }),
    );
    try {
      const routed = await withTenant(schoolId, (db) =>
        settlementForInvoice(db, schoolId, secondaryInvoiceId),
      );
      expect(routed.source).toBe("SECTION");
      expect(routed.transfer.bankAccountNumber).toBeNull();
      expect(routed.paystack.enabled).toBe(false);
      const availability = evaluateAvailability(
        { isPlatformDisabled: () => false } as never,
        routed.transfer,
      );
      expect(availability.destination).toBeNull();
      expect(availability.reason).toBe("BANK_DETAILS_INCOMPLETE");
    } finally {
      await withTenant(schoolId, (db) =>
        db.schoolSettlementAccount.update({
          where: { schoolId_section: { schoolId, section: "SECONDARY" } },
          data: {
            bankAccountNumber: "3333333333",
            paystackPaymentsEnabled: true,
            paystackSubaccountCode: "ACCT_secondary",
          },
        }),
      );
    }
  });

  it("no section row keeps school-level routing (existing schools unchanged)", async () => {
    await withTenant(schoolId, (db) =>
      db.schoolSettlementAccount.delete({
        where: { schoolId_section: { schoolId, section: "NURSERY_PRIMARY" } },
      }),
    );
    const routed = await withTenant(schoolId, (db) =>
      settlementForInvoice(db, schoolId, primaryInvoiceId),
    );
    expect(routed.source).toBe("SCHOOL");
    expect(routed.transfer.bankAccountNumber).toBe("1111111111");
    expect(routed.paystack.subaccountCode).toBe("ACCT_school_level");
  });

  it("cross-tenant: another school cannot see the section rows", async () => {
    const rows = await withTenant(otherSchoolId, (db) =>
      db.schoolSettlementAccount.findMany({ where: { schoolId } }),
    );
    expect(rows).toEqual([]);
    const routed = await withTenant(otherSchoolId, (db) =>
      settlementForInvoice(db, otherSchoolId, secondaryInvoiceId),
    );
    expect(routed.source).toBe("SCHOOL");
    expect(routed.transfer.bankAccountNumber).toBeNull();
  });
});
