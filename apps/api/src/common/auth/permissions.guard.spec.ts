import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ForbiddenError, UnauthorizedError } from "@school-kit/types";

import { AuthService } from "../../modules/auth/auth.service";
import type { AuthContext } from "./auth-context";
import {
  assertStudentCreditAdjustAllowed,
  FinanceOption,
  studentCreditAdjustState,
} from "./finance-visibility";
import { Permissions } from "./permissions.decorator";
import { PermissionsGuard } from "./permissions.guard";

// Integration spec — real DB, real RLS, real role rows (same harness shape as
// the service specs). The guard re-fetches permissions under withTenant, so it
// needs genuine users/roles, not mocks.

let phoneCounter = 0;
function randomPhone(): string {
  phoneCounter += 1;
  const random = Math.floor(Math.random() * 1_000_000_00)
    .toString()
    .padStart(8, "0");
  return `+23489${(phoneCounter % 100).toString().padStart(2, "0")}${random}`;
}

// A throwaway controller whose decorated methods carry real @Permissions
// metadata for the Reflector to read.
class FakeController {
  @Permissions("student.read")
  read(): void {}

  @Permissions("student.create")
  create(): void {}

  @Permissions("academic-year.delete")
  ownerOnlyDelete(): void {}

  // Finance visibility handlers (2026-12-19).
  @Permissions("finance.dashboard.read")
  @FinanceOption("dashboard_summary")
  financeDashboard(): void {}

  @Permissions("invoice.read")
  @FinanceOption("invoices")
  invoices(): void {}

  @Permissions("invoice.issue")
  invoiceIssue(): void {}

  @Permissions("payment.refund")
  @FinanceOption("refunds")
  refund(): void {}

  // Student-credit adjust handlers (2026-12-23): bursar by default,
  // switchable off in finance visibility (controller re-check).
  @Permissions("student-credit.adjust")
  @FinanceOption("student_credit")
  studentCreditAdjust(): void {}

  // Deliberately undecorated — exercises the fail-closed branch.
  undeclared(): void {}
}

function makeCtx(handler: () => void, user: AuthContext | undefined): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => FakeController,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe("PermissionsGuard", () => {
  const runId = Math.random().toString(36).slice(2, 8);
  const reqCtx = { ipAddress: "127.0.0.1", userAgent: "vitest" };
  const authService = new AuthService();
  const guard = new PermissionsGuard(new Reflector());
  const schoolIdsToCleanup = new Set<string>();

  afterAll(async () => {
    for (const id of schoolIdsToCleanup) {
      await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    }
    await basePrisma.$disconnect();
  });

  // Signs up a school; returns the owner authCtx.
  async function createSchoolWithOwner(suffix: string) {
    const signed = await authService.signupOwner(
      {
        schoolName: `Perm Guard ${suffix}`,
        schoolSlug: `pg-${suffix}-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `owner-${suffix}-${runId}@example.test`,
        ownerPhone: randomPhone(),
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      reqCtx,
    );
    schoolIdsToCleanup.add(signed.school.id);
    await basePrisma.school.update({
      where: { id: signed.school.id },
      data: { status: "ACTIVE", onboardingStep: 5 },
    });
    return {
      schoolId: signed.school.id,
      ownerAuthCtx: {
        sessionId: "sess",
        userId: signed.user.id,
        schoolId: signed.school.id,
      } as AuthContext,
    };
  }

  // Creates a user in the school and grants the named system role (or no role).
  async function createUser(
    schoolId: string,
    suffix: string,
    roleKey: string | null,
  ): Promise<AuthContext> {
    return withTenant(schoolId, async (db) => {
      const u = await db.user.create({
        data: {
          schoolId,
          firstName: "Test",
          lastName: "User",
          email: `${suffix}-${runId}@example.test`,
          phone: randomPhone(),
          passwordHash: "argon2id$placeholder",
        },
        select: { id: true },
      });
      if (roleKey) {
        const role = await db.role.findFirst({
          where: { schoolId: null, key: roleKey, isSystem: true },
          select: { id: true },
        });
        if (!role) throw new Error(`system role ${roleKey} not seeded`);
        await db.userRole.create({ data: { userId: u.id, roleId: role.id } });
      }
      return { sessionId: "sess", userId: u.id, schoolId } as AuthContext;
    });
  }

  it("owner (wildcard) is allowed everything, including owner-only deletes", async () => {
    const { ownerAuthCtx } = await createSchoolWithOwner("owner");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.ownerOnlyDelete, ownerAuthCtx)),
    ).resolves.toBe(true);
  });

  it("admin is allowed a normal mutation", async () => {
    const { schoolId } = await createSchoolWithOwner("admin-allow");
    const admin = await createUser(schoolId, "admin-allow", "admin");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.create, admin)),
    ).resolves.toBe(true);
  });

  it("admin is DENIED an owner-only delete (lacks academic-year.delete)", async () => {
    const { schoolId } = await createSchoolWithOwner("admin-deny");
    const admin = await createUser(schoolId, "admin-deny", "admin");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.ownerOnlyDelete, admin)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("teacher is allowed student.read but DENIED student.create", async () => {
    const { schoolId } = await createSchoolWithOwner("teacher");
    const teacher = await createUser(schoolId, "teacher", "teacher");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.read, teacher)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.create, teacher)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a user with no role is denied", async () => {
    const { schoolId } = await createSchoolWithOwner("norole");
    const noRole = await createUser(schoolId, "norole", null);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.read, noRole)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("fails closed when the handler declares no @Permissions", async () => {
    const { ownerAuthCtx } = await createSchoolWithOwner("noperms");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.undeclared, ownerAuthCtx)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("rejects an inactive user even with the right role", async () => {
    const { schoolId } = await createSchoolWithOwner("inactive");
    const admin = await createUser(schoolId, "inactive", "admin");
    // users is FORCE-RLS tenant-scoped — update under withTenant, not basePrisma.
    await withTenant(schoolId, (db) =>
      db.user.update({ where: { id: admin.userId }, data: { isActive: false } }),
    );
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.create, admin)),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  // ─── Finance visibility (2026-12-19) ────────────────────────────────────
  // Principal/Head/deputies: no finance by default. An admin grant opens
  // exactly the marked handlers; SUMMARY opens none of them.

  async function grant(
    schoolId: string,
    data: { subjectType: string; roleKey?: string; userId?: string; level: string; options?: string[] },
  ) {
    await withTenant(schoolId, (db) =>
      db.financeVisibilityGrant.create({ data: { schoolId, options: [], ...data } }),
    );
  }

  it("principal with no grant is denied finance; SUMMARY still denies endpoints", async () => {
    const { schoolId } = await createSchoolWithOwner("fv-off");
    const principal = await createUser(schoolId, "fv-off", "principal");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.financeDashboard, principal)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await grant(schoolId, { subjectType: "ROLE", roleKey: "principal", level: "SUMMARY" });
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.financeDashboard, principal)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.invoices, principal)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("READ_ONLY role grant opens marked reads, never invoice.issue or refunds", async () => {
    const { schoolId } = await createSchoolWithOwner("fv-ro");
    const head = await createUser(schoolId, "fv-ro", "head_teacher");
    await grant(schoolId, { subjectType: "ROLE", roleKey: "head_teacher", level: "READ_ONLY" });
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.financeDashboard, head)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.invoices, head)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.invoiceIssue, head)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.refund, head)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("person OFF overrides a FULL role grant; person CUSTOM opens only its option", async () => {
    const { schoolId } = await createSchoolWithOwner("fv-person");
    const vice = await createUser(schoolId, "fv-person", "vice_principal");
    await grant(schoolId, { subjectType: "ROLE", roleKey: "vice_principal", level: "FULL" });
    await grant(schoolId, { subjectType: "USER", userId: vice.userId, level: "OFF" });
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.invoices, vice)),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const { schoolId: school2 } = await createSchoolWithOwner("fv-custom");
    const deputy = await createUser(school2, "fv-custom", "assistant_head_teacher");
    await grant(school2, {
      subjectType: "USER",
      userId: deputy.userId,
      level: "CUSTOM",
      options: ["invoices"],
    });
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.invoices, deputy)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.financeDashboard, deputy)),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("bursar cannot refund by default; an explicit refunds grant opens it", async () => {
    const { schoolId } = await createSchoolWithOwner("fv-bursar");
    const bursar = await createUser(schoolId, "fv-bursar", "bursar");
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.financeDashboard, bursar)),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.refund, bursar)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await grant(schoolId, {
      subjectType: "USER",
      userId: bursar.userId,
      level: "CUSTOM",
      options: ["refunds"],
    });
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.refund, bursar)),
    ).resolves.toBe(true);
  });

  it("student-credit adjust: bursar on by default, off by grant; teacher denied; owner/admin on", async () => {
    const { schoolId, ownerAuthCtx } = await createSchoolWithOwner("fv-credit");
    const bursar = await createUser(schoolId, "fv-credit", "bursar");
    const admin = await createUser(schoolId, "fv-credit-admin", "admin");
    const teacher = await createUser(schoolId, "fv-credit-teacher", "teacher");
    const handler = FakeController.prototype.studentCreditAdjust;

    // Default: owner (wildcard), admin and bursar pass guard + re-check.
    for (const ctx of [ownerAuthCtx, admin, bursar]) {
      await expect(guard.canActivate(makeCtx(handler, ctx))).resolves.toBe(true);
      await expect(assertStudentCreditAdjustAllowed(ctx)).resolves.toBeUndefined();
      // The bursary UI's canAdjust flag resolves the same way.
      await expect(studentCreditAdjustState(ctx)).resolves.toBe("allowed");
    }
    // Teacher holds neither the permission nor a grant.
    await expect(guard.canActivate(makeCtx(handler, teacher))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(studentCreditAdjustState(teacher)).resolves.toBe("denied");

    // Admin switches the bursar ROLE off: guard still passes on role
    // permission, the controller re-check denies. Owner/admin unaffected.
    await grant(schoolId, { subjectType: "ROLE", roleKey: "bursar", level: "OFF" });
    await expect(guard.canActivate(makeCtx(handler, bursar))).resolves.toBe(true);
    await expect(assertStudentCreditAdjustAllowed(bursar)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(assertStudentCreditAdjustAllowed(admin)).resolves.toBeUndefined();
    await expect(assertStudentCreditAdjustAllowed(ownerAuthCtx)).resolves.toBeUndefined();
    // canAdjust hides the adjust forms for the switched-off bursar only.
    await expect(studentCreditAdjustState(bursar)).resolves.toBe("denied");
    await expect(studentCreditAdjustState(admin)).resolves.toBe("allowed");
    await expect(studentCreditAdjustState(ownerAuthCtx)).resolves.toBe("allowed");

    // A person grant ticking student_credit overrides the role OFF.
    await grant(schoolId, {
      subjectType: "USER",
      userId: bursar.userId,
      level: "CUSTOM",
      options: ["student_credit"],
    });
    await expect(assertStudentCreditAdjustAllowed(bursar)).resolves.toBeUndefined();
    await expect(studentCreditAdjustState(bursar)).resolves.toBe("allowed");
  });

  it("student-credit adjust: principal only where an admin enabled finance FULL", async () => {
    const { schoolId } = await createSchoolWithOwner("fv-credit-principal");
    const principal = await createUser(schoolId, "fv-credit-principal", "principal");
    const handler = FakeController.prototype.studentCreditAdjust;
    await expect(guard.canActivate(makeCtx(handler, principal))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await grant(schoolId, { subjectType: "ROLE", roleKey: "principal", level: "READ_ONLY" });
    await expect(guard.canActivate(makeCtx(handler, principal))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(studentCreditAdjustState(principal)).resolves.toBe("denied");
    await withTenant(schoolId, (db) =>
      db.financeVisibilityGrant.updateMany({
        where: { schoolId, subjectType: "ROLE", roleKey: "principal" },
        data: { level: "FULL" },
      }),
    );
    await expect(guard.canActivate(makeCtx(handler, principal))).resolves.toBe(true);
    await expect(assertStudentCreditAdjustAllowed(principal)).resolves.toBeUndefined();
    await expect(studentCreditAdjustState(principal)).resolves.toBe("allowed");
  });

  it("rejects when req.user is absent (AuthGuard not run)", async () => {
    await expect(
      guard.canActivate(makeCtx(FakeController.prototype.read, undefined)),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });
});
