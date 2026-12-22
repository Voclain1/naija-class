import { SetMetadata } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  ForbiddenError,
  PERMISSION_WILDCARD,
  UnauthorizedError,
  resolveFinanceVisibility,
  studentCreditAdjustDisabledByGrant,
  type FinanceVisibilityGrantLike,
  type FinanceVisibilityLevel,
  type FinanceVisibilityOption,
  type ResolvedFinanceVisibility,
} from "@school-kit/types";

// Finance visibility gate (2026-12-19, Voclain — see
// packages/types/src/finance/finance-visibility.dto.ts for the levels).
//
// A handler that a finance-visibility grant may open carries
// @FinanceOption("invoices") (etc.) beside its ordinary @Permissions.
// PermissionsGuard then allows the request when EITHER the person's roles
// carry the permission (owner/admin/bursar as today) OR their resolved
// grant includes that exact option and the option covers the declared
// permission. A grant never satisfies a handler with no @FinanceOption, so
// invoice.issue, finance.debtors.remind, payment-link creation and every
// other finance write stay with the roles that hold them today.

export const FINANCE_OPTION_METADATA_KEY = "finance-visibility-option";

export const FinanceOption = (option: FinanceVisibilityOption) =>
  SetMetadata(FINANCE_OPTION_METADATA_KEY, option);

const LEVELS: readonly string[] = ["OFF", "SUMMARY", "READ_ONLY", "CUSTOM", "FULL"];
const OPTIONS: readonly string[] = [
  "dashboard_summary",
  "debtors",
  "invoices",
  "payments",
  "receipts",
  "reports_export",
  "record_payment",
  "refunds",
  "student_credit",
];

/** Defensive coercion of a grant row: unknown level/option values (a future
 *  vocabulary, a hand-edited row) resolve to OFF / dropped, never open. */
export function coerceFinanceGrant(row: {
  subjectType: string;
  roleKey: string | null;
  userId: string | null;
  level: string;
  options: unknown;
}): FinanceVisibilityGrantLike {
  return {
    subjectType: row.subjectType === "USER" ? "USER" : "ROLE",
    roleKey: row.roleKey,
    userId: row.userId,
    level: (LEVELS.includes(row.level) ? row.level : "OFF") as FinanceVisibilityLevel,
    options: (Array.isArray(row.options) ? row.options : []).filter(
      (o): o is FinanceVisibilityOption => typeof o === "string" && OPTIONS.includes(o),
    ),
  };
}

/**
 * Resolve one person's finance visibility inside the caller's tenant
 * transaction (no second withTenant — dashboard pool lesson). One bounded
 * read: this school's grants for the person's leadership roles plus their
 * own person grant.
 */
export async function financeVisibilityFor(
  db: PrismaClient,
  args: { schoolId: string; userId: string; roleKeys: readonly string[] },
): Promise<ResolvedFinanceVisibility> {
  const rows = await db.financeVisibilityGrant.findMany({
    where: {
      schoolId: args.schoolId,
      OR: [
        { subjectType: "USER", userId: args.userId },
        { subjectType: "ROLE", roleKey: { in: [...args.roleKeys] } },
      ],
    },
    select: { subjectType: true, roleKey: true, userId: true, level: true, options: true },
  });
  return resolveFinanceVisibility(args.roleKeys, args.userId, rows.map(coerceFinanceGrant));
}

/**
 * Service-layer second gate for finance reads whose service re-checked the
 * owner/admin/bursar role: default finance viewers pass, and so does a
 * person an admin granted this exact option. Everyone else is refused,
 * whatever permission a custom role handed them.
 */
export async function assertFinanceOption(
  authCtx: { schoolId: string; userId: string },
  option: FinanceVisibilityOption,
): Promise<void> {
  const allowed = await withTenant(authCtx.schoolId, async (db) => {
    const user = await db.user.findUnique({
      where: { id: authCtx.userId },
      select: { isActive: true },
    });
    if (!user?.isActive) return "inactive" as const;
    const grants = await db.userRole.findMany({
      where: { userId: authCtx.userId },
      select: { role: { select: { key: true } } },
    });
    const visibility = await financeVisibilityFor(db, {
      schoolId: authCtx.schoolId,
      userId: authCtx.userId,
      roleKeys: grants.map((g) => g.role.key),
    });
    return visibility.isDefaultFinanceViewer || visibility.explicitOptions.includes(option)
      ? ("allowed" as const)
      : ("denied" as const);
  });
  if (allowed === "inactive") {
    throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  }
  if (allowed === "denied") {
    throw new ForbiddenError("Finance figures are not enabled for your role.");
  }
}

/**
 * Second gate for the student-credit adjust handlers (manual grant /
 * adjust / refund-out / reversal / wrong-account / auto-apply config).
 * PermissionsGuard has already passed the caller on `student-credit.adjust`
 * (owner wildcard, admin, bursar by default) or on an explicit
 * `student_credit` finance grant; this refuses the one case the guard
 * cannot see — an owner/admin has switched student-credit adjustments off
 * for the bursar role or this person in Settings → Finance visibility
 * (Voclain, 2026-12-23; see studentCreditAdjustDisabledByGrant in
 * @school-kit/types). Replaces the old owner/admin role re-check, which
 * contradicted the bursar-by-default decision.
 */
export async function assertStudentCreditAdjustAllowed(
  authCtx: { schoolId: string; userId: string },
): Promise<void> {
  const allowed = await studentCreditAdjustState(authCtx);
  if (allowed === "inactive") {
    throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  }
  if (allowed === "denied") {
    throw new ForbiddenError(
      "Student-credit adjustments are switched off for your role. An owner or admin can switch them on in Settings → Finance visibility.",
    );
  }
}

/**
 * The full adjust decision in one place, for the assert above and for the
 * `canAdjust` flag the bursary UI renders from (config/balance DTOs): the
 * caller holds `student-credit.adjust` by role (owner wildcard, admin,
 * bursar by default) or an explicit `student_credit` finance grant, AND
 * no admin grant has switched it off for the bursar role/person. The UI
 * permission list alone cannot show the switched-off case — /auth/me
 * keeps the bursar's role permission — so the server resolves it here.
 * Presentation only for the DTO; the assert remains the gate.
 */
export async function studentCreditAdjustState(
  authCtx: { schoolId: string; userId: string },
): Promise<"allowed" | "denied" | "inactive"> {
  return withTenant(authCtx.schoolId, async (db) => {
    const user = await db.user.findUnique({
      where: { id: authCtx.userId },
      select: { isActive: true },
    });
    if (!user?.isActive) return "inactive" as const;
    const grants = await db.userRole.findMany({
      where: { userId: authCtx.userId },
      select: { role: { select: { key: true, permissions: true } } },
    });
    const roleKeys = grants.map((g) => g.role.key);
    const permissions = new Set<string>();
    for (const g of grants) {
      if (Array.isArray(g.role.permissions)) {
        for (const p of g.role.permissions) if (typeof p === "string") permissions.add(p);
      }
    }
    const rows = await db.financeVisibilityGrant.findMany({
      where: {
        schoolId: authCtx.schoolId,
        OR: [
          { subjectType: "USER", userId: authCtx.userId },
          { subjectType: "ROLE", roleKey: { in: [...roleKeys] } },
        ],
      },
      select: { subjectType: true, roleKey: true, userId: true, level: true, options: true },
    });
    const coerced = rows.map(coerceFinanceGrant);
    if (studentCreditAdjustDisabledByGrant(roleKeys, authCtx.userId, coerced)) {
      return "denied" as const;
    }
    const visibility = resolveFinanceVisibility(roleKeys, authCtx.userId, coerced);
    const holds =
      permissions.has(PERMISSION_WILDCARD) ||
      permissions.has("student-credit.adjust") ||
      visibility.explicitOptions.includes("student_credit");
    return holds ? ("allowed" as const) : ("denied" as const);
  });
}
