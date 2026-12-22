import { describe, expect, it } from "vitest";

import {
  financeOptionCoversPermission,
  financeVisibilityOptionsForLevel,
  financeVisibilityPermissions,
  resolveFinanceVisibility,
  studentCreditAdjustDisabledByGrant,
  type FinanceVisibilityGrantLike,
} from "@school-kit/types";

// Finance visibility (2026-12-19): default owner/admin/bursar only;
// Principal/Head/deputies off unless an admin enables per role/person.

const roleGrant = (
  roleKey: string,
  level: FinanceVisibilityGrantLike["level"],
  options: FinanceVisibilityGrantLike["options"] = [],
): FinanceVisibilityGrantLike => ({
  subjectType: "ROLE",
  roleKey,
  userId: null,
  level,
  options,
});

const personGrant = (
  userId: string,
  level: FinanceVisibilityGrantLike["level"],
  options: FinanceVisibilityGrantLike["options"] = [],
): FinanceVisibilityGrantLike => ({
  subjectType: "USER",
  roleKey: null,
  userId,
  level,
  options,
});

describe("resolveFinanceVisibility", () => {
  it.each(["owner", "admin", "bursar"])("%s sees figures by default, no grant needed", (role) => {
    const resolved = resolveFinanceVisibility([role], "u1", []);
    expect(resolved.isDefaultFinanceViewer).toBe(true);
    expect(resolved.dashboardFigures).toBe(true);
    expect(resolved.summaryCounts).toBe(true);
    // Default access is not an explicit grant: it must not open refunds
    // for a bursar through the guard's grant path.
    expect(resolved.explicitOptions).toEqual([]);
  });

  it.each(["principal", "head_teacher", "vice_principal", "assistant_head_teacher", "teacher", "secretary"])(
    "%s sees no finance by default",
    (role) => {
      const resolved = resolveFinanceVisibility([role], "u1", []);
      expect(resolved.level).toBe("OFF");
      expect(resolved.options).toEqual([]);
      expect(resolved.summaryCounts).toBe(false);
      expect(resolved.dashboardFigures).toBe(false);
    },
  );

  it("SUMMARY is counts only: no options, no figures", () => {
    const resolved = resolveFinanceVisibility(
      ["principal"],
      "u1",
      [roleGrant("principal", "SUMMARY")],
    );
    expect(resolved.level).toBe("SUMMARY");
    expect(resolved.summaryCounts).toBe(true);
    expect(resolved.dashboardFigures).toBe(false);
    expect(resolved.options).toEqual([]);
    expect(financeVisibilityPermissions(resolved.options)).toEqual([]);
  });

  it("READ_ONLY opens figures/debtors/invoices/payments/receipts, never writes or export", () => {
    const resolved = resolveFinanceVisibility(
      ["head_teacher"],
      "u1",
      [roleGrant("head_teacher", "READ_ONLY")],
    );
    expect(resolved.options).toEqual([
      "dashboard_summary",
      "debtors",
      "invoices",
      "payments",
      "receipts",
    ]);
    expect(resolved.dashboardFigures).toBe(true);
    const permissions = financeVisibilityPermissions(resolved.options);
    expect(permissions).toContain("finance.dashboard.read");
    expect(permissions).not.toContain("payment.record");
    expect(permissions).not.toContain("payment.refund");
    expect(permissions).not.toContain("export.table");
    expect(permissions).not.toContain("finance.debtors.remind");
    expect(permissions).not.toContain("invoice.issue");
  });

  it("CUSTOM is exactly the ticked options", () => {
    const resolved = resolveFinanceVisibility(
      ["vice_principal"],
      "u1",
      [roleGrant("vice_principal", "CUSTOM", ["debtors", "record_payment"])],
    );
    expect(resolved.options).toEqual(["debtors", "record_payment"]);
    expect(resolved.dashboardFigures).toBe(false);
    expect(resolved.summaryCounts).toBe(true);
  });

  it("FULL is every option including export, record, refunds and student credit", () => {
    const resolved = resolveFinanceVisibility(
      ["assistant_head_teacher"],
      "u1",
      [roleGrant("assistant_head_teacher", "FULL")],
    );
    expect(resolved.options).toHaveLength(9);
    expect(financeVisibilityPermissions(resolved.options)).toEqual(
      expect.arrayContaining([
        "export.table",
        "payment.record",
        "payment.refund",
        "student-credit.adjust",
      ]),
    );
  });

  it("a person grant overrides the role grant completely, including OFF", () => {
    const grants = [roleGrant("principal", "FULL"), personGrant("u1", "OFF")];
    const resolved = resolveFinanceVisibility(["principal"], "u1", grants);
    expect(resolved.level).toBe("OFF");
    expect(resolved.options).toEqual([]);
    expect(resolved.summaryCounts).toBe(false);
    // Another principal still gets the role grant.
    expect(resolveFinanceVisibility(["principal"], "u2", grants).level).toBe("FULL");
  });

  it("a person grant can switch finance on when the role is off", () => {
    const resolved = resolveFinanceVisibility(
      ["principal"],
      "u1",
      [personGrant("u1", "READ_ONLY")],
    );
    expect(resolved.dashboardFigures).toBe(true);
  });

  it("role grants union across leadership roles held", () => {
    const resolved = resolveFinanceVisibility(
      ["principal", "vice_principal"],
      "u1",
      [roleGrant("principal", "SUMMARY"), roleGrant("vice_principal", "CUSTOM", ["invoices"])],
    );
    expect(resolved.options).toEqual(["invoices"]);
    expect(resolved.summaryCounts).toBe(true);
  });

  it("an explicit refunds grant for a bursar is explicit, default access is not", () => {
    const resolved = resolveFinanceVisibility(
      ["bursar"],
      "u1",
      [personGrant("u1", "CUSTOM", ["refunds"])],
    );
    expect(resolved.isDefaultFinanceViewer).toBe(true);
    expect(resolved.explicitOptions).toEqual(["refunds"]);
  });
});

describe("financeVisibilityOptionsForLevel / option coverage", () => {
  it("derives each level", () => {
    expect(financeVisibilityOptionsForLevel("OFF")).toEqual([]);
    expect(financeVisibilityOptionsForLevel("SUMMARY")).toEqual([]);
    expect(financeVisibilityOptionsForLevel("CUSTOM", ["receipts"])).toEqual(["receipts"]);
    expect(financeVisibilityOptionsForLevel("FULL")).toHaveLength(9);
  });

  it("an option covers only its own permission (bulk PDF is reports_export)", () => {
    expect(financeOptionCoversPermission("invoices", "invoice.read")).toBe(true);
    expect(financeOptionCoversPermission("invoices", "invoice.issue")).toBe(false);
    expect(financeOptionCoversPermission("debtors", "finance.debtors.remind")).toBe(false);
    expect(financeOptionCoversPermission("record_payment", "payment.record")).toBe(true);
    expect(financeOptionCoversPermission("reports_export", "invoice.read")).toBe(true);
    expect(financeOptionCoversPermission("receipts", "payment.refund")).toBe(false);
    expect(financeOptionCoversPermission("student_credit", "student-credit.adjust")).toBe(true);
    expect(financeOptionCoversPermission("payments", "student-credit.adjust")).toBe(false);
  });
});

// Student-credit adjustments (Voclain, 2026-12-23): on for owner/admin/
// bursar by default; an admin grant for the bursar role or one person
// without the student_credit option switches them off.
describe("studentCreditAdjustDisabledByGrant", () => {
  it("bursar, owner and admin are on by default (no grant)", () => {
    for (const role of ["bursar", "owner", "admin"]) {
      expect(studentCreditAdjustDisabledByGrant([role], "u1", []), role).toBe(false);
    }
  });

  it("a bursar role grant without student_credit switches adjust off; FULL/CUSTOM tick keeps it on", () => {
    for (const level of ["OFF", "SUMMARY", "READ_ONLY"] as const) {
      expect(
        studentCreditAdjustDisabledByGrant(["bursar"], "u1", [roleGrant("bursar", level)]),
        level,
      ).toBe(true);
    }
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u1", [
        roleGrant("bursar", "CUSTOM", ["payments", "refunds"]),
      ]),
    ).toBe(true);
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u1", [roleGrant("bursar", "FULL")]),
    ).toBe(false);
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u1", [
        roleGrant("bursar", "CUSTOM", ["student_credit"]),
      ]),
    ).toBe(false);
  });

  it("a person grant overrides the bursar role grant, both ways", () => {
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u1", [
        roleGrant("bursar", "FULL"),
        personGrant("u1", "OFF"),
      ]),
    ).toBe(true);
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u1", [
        roleGrant("bursar", "OFF"),
        personGrant("u1", "CUSTOM", ["student_credit"]),
      ]),
    ).toBe(false);
    // Another bursar still follows the role grant.
    expect(
      studentCreditAdjustDisabledByGrant(["bursar"], "u2", [
        roleGrant("bursar", "OFF"),
        personGrant("u1", "FULL"),
      ]),
    ).toBe(true);
  });

  it("owner/admin are never switched off by a grant", () => {
    for (const role of ["owner", "admin"]) {
      expect(
        studentCreditAdjustDisabledByGrant([role, "bursar"], "u1", [
          roleGrant("bursar", "OFF"),
          personGrant("u1", "OFF"),
        ]),
        role,
      ).toBe(false);
    }
  });

  it("a leadership role grant held alongside bursar does not remove the bursar default", () => {
    expect(
      studentCreditAdjustDisabledByGrant(["bursar", "principal"], "u1", [
        roleGrant("principal", "OFF"),
      ]),
    ).toBe(false);
  });
});
