import { z } from "zod";

// Finance visibility (2026-12-19, Voclain): who may see the school's money.
//
// Default: figures are for owner / admin / bursar only. Principal, Head
// Teacher and the deputies (Vice Principal / Assistant Head Teacher) get NO
// finance figures — including on the oversight dashboard, which used to show
// them the fees summary. An owner/admin may switch finance on per leadership
// ROLE or per PERSON, at one of these levels:
//
//   OFF       — nothing.
//   SUMMARY   — dashboard counts only (how many invoices are fully paid, how
//               many families still owe). No amounts anywhere.
//   READ_ONLY — dashboard figures, debtors, invoices, payments and receipts,
//               read-only. No recording, no refunds, no export.
//   CUSTOM    — exactly the options ticked (see FINANCE_VISIBILITY_OPTIONS).
//   FULL      — every option, including reports/export, recording a payment,
//               refunds and student-credit adjustments.
//
// A per-person grant overrides the person's role grant(s) completely, so an
// admin can turn finance off for one principal while the role stays on (and
// the other way round). With no person grant, role grants union.
//
// Bursar exception (Voclain, 2026-12-23): the bursar has almost the same
// finance privileges as the owner by default — including
// `student-credit.adjust` — except where an owner/admin turns it off here.
// Figures and the bursar's other finance permissions still cannot be
// switched off in this screen; what a bursar role/person grant controls is
// the `student_credit` option. With no grant, student-credit adjustments
// are on for the bursar; once an admin sets a bursar role or person grant,
// that grant is authoritative for the option (FULL or CUSTOM with
// `student_credit` ticked keeps it on; OFF / SUMMARY / READ_ONLY / CUSTOM
// without the tick turns it off), and clearing the grant restores the
// default. Owner/admin are never switched off by a grant. See
// studentCreditAdjustDisabledByGrant below.
//
// The grant is NOT a role-permission edit: system roles are global rows
// shared by every school, so a per-school choice lives in its own tenant
// table (finance_visibility_grants) and the API guard resolves it per
// request. Effective permissions (for nav/UI filtering) are derived from the
// options by financeVisibilityPermissions() below; the server gate is the
// option check in PermissionsGuard, never the UI list.

export const FINANCE_VISIBILITY_OPTIONS = [
  "dashboard_summary",
  "debtors",
  "invoices",
  "payments",
  "receipts",
  "reports_export",
  "record_payment",
  "refunds",
  "student_credit",
] as const;
export type FinanceVisibilityOption = (typeof FINANCE_VISIBILITY_OPTIONS)[number];

export const FINANCE_VISIBILITY_LEVELS = [
  "OFF",
  "SUMMARY",
  "READ_ONLY",
  "CUSTOM",
  "FULL",
] as const;
export type FinanceVisibilityLevel = (typeof FINANCE_VISIBILITY_LEVELS)[number];

/** Roles an admin can set finance visibility for as a role: the leadership
 *  roles (finance off by default, switchable on) plus the bursar (finance
 *  on by default; a grant here only governs the `student_credit` option —
 *  see the header). */
export const FINANCE_VISIBILITY_ROLE_KEYS = [
  "bursar",
  "principal",
  "head_teacher",
  "vice_principal",
  "assistant_head_teacher",
] as const;
export type FinanceVisibilityRoleKey = (typeof FINANCE_VISIBILITY_ROLE_KEYS)[number];

/** Roles that see figures by default, grant or no grant. Bursar still
 *  cannot refund by default (payment.refund stays owner/admin) unless an
 *  admin grants that person the refunds option explicitly; student-credit
 *  adjustments are the reverse — on by default for the bursar, off only
 *  where an admin grant says so (studentCreditAdjustDisabledByGrant). */
export const FINANCE_DEFAULT_ROLE_KEYS = ["owner", "admin", "bursar"] as const;

const READ_ONLY_OPTIONS: readonly FinanceVisibilityOption[] = [
  "dashboard_summary",
  "debtors",
  "invoices",
  "payments",
  "receipts",
];

/** The options a level carries. CUSTOM keeps the ticked set; SUMMARY and
 *  OFF carry no options (SUMMARY is counts on the dashboard DTO only and
 *  must never satisfy a finance endpoint). */
export function financeVisibilityOptionsForLevel(
  level: FinanceVisibilityLevel,
  custom: readonly FinanceVisibilityOption[] = [],
): FinanceVisibilityOption[] {
  switch (level) {
    case "FULL":
      return [...FINANCE_VISIBILITY_OPTIONS];
    case "READ_ONLY":
      return [...READ_ONLY_OPTIONS];
    case "CUSTOM":
      return FINANCE_VISIBILITY_OPTIONS.filter((o) => custom.includes(o));
    case "SUMMARY":
    case "OFF":
      return [];
  }
}

export interface FinanceVisibilityGrantLike {
  subjectType: "ROLE" | "USER";
  roleKey: string | null;
  userId: string | null;
  level: FinanceVisibilityLevel;
  options: readonly FinanceVisibilityOption[];
}

export interface ResolvedFinanceVisibility {
  /** True for owner/admin/bursar: figures by default, no grant needed. */
  isDefaultFinanceViewer: boolean;
  /** The level that applies to this person (FULL for default viewers). */
  level: FinanceVisibilityLevel;
  /** Effective options (all of them for default viewers). */
  options: FinanceVisibilityOption[];
  /** Options from an explicit grant only, ignoring default-viewer status.
   *  The guard uses this: a bursar's default access must not open refunds,
   *  but an admin granting that bursar the refunds option must. */
  explicitOptions: FinanceVisibilityOption[];
  /** Dashboard counts (paid / debtors) with no amounts. */
  summaryCounts: boolean;
  /** Dashboard amounts (collected / billed / outstanding / by level). */
  dashboardFigures: boolean;
}

export function resolveFinanceVisibility(
  roleKeys: readonly string[],
  userId: string,
  grants: readonly FinanceVisibilityGrantLike[],
): ResolvedFinanceVisibility {
  const person = grants.find((g) => g.subjectType === "USER" && g.userId === userId);
  const roleGrants = grants.filter(
    (g) => g.subjectType === "ROLE" && g.roleKey !== null && roleKeys.includes(g.roleKey),
  );
  const granted = person
    ? resolvedFrom(person.level, person.options)
    : roleGrants.length === 0
      ? resolvedFrom("OFF", [])
      : null;
  if (granted) {
    if (roleKeys.some((k) => (FINANCE_DEFAULT_ROLE_KEYS as readonly string[]).includes(k))) {
      return {
        isDefaultFinanceViewer: true,
        level: "FULL",
        options: [...FINANCE_VISIBILITY_OPTIONS],
        explicitOptions: granted.options,
        summaryCounts: true,
        dashboardFigures: true,
      };
    }
    return granted;
  }

  // Union across leadership roles held. SUMMARY is the floor: any grant
  // above OFF at least shows counts; options union on top.
  const options = FINANCE_VISIBILITY_OPTIONS.filter((o) =>
    roleGrants.some((g) => financeVisibilityOptionsForLevel(g.level, g.options).includes(o)),
  );
  const anySummary = roleGrants.some((g) => g.level !== "OFF");
  const level: FinanceVisibilityLevel =
    options.length === FINANCE_VISIBILITY_OPTIONS.length
      ? "FULL"
      : options.length > 0
        ? "CUSTOM"
        : anySummary
          ? "SUMMARY"
          : "OFF";
  if (roleKeys.some((k) => (FINANCE_DEFAULT_ROLE_KEYS as readonly string[]).includes(k))) {
    return {
      isDefaultFinanceViewer: true,
      level: "FULL",
      options: [...FINANCE_VISIBILITY_OPTIONS],
      explicitOptions: options,
      summaryCounts: true,
      dashboardFigures: true,
    };
  }
  return {
    isDefaultFinanceViewer: false,
    level,
    options,
    explicitOptions: options,
    summaryCounts: anySummary,
    dashboardFigures: options.includes("dashboard_summary"),
  };
}

function resolvedFrom(
  level: FinanceVisibilityLevel,
  custom: readonly FinanceVisibilityOption[],
): ResolvedFinanceVisibility {
  const options = financeVisibilityOptionsForLevel(level, custom);
  return {
    isDefaultFinanceViewer: false,
    level,
    options,
    explicitOptions: options,
    summaryCounts: level !== "OFF",
    dashboardFigures: options.includes("dashboard_summary"),
  };
}

/**
 * Permission strings an option set adds to a person's effective permissions
 * (nav and button filtering only — PermissionsGuard re-checks the option
 * itself on every finance handler, and a grant never satisfies a handler
 * that carries no finance option, e.g. invoice.issue or debtors/remind).
 *
 * reports_export maps to export.table (Excel/PDF of a list already on
 * screen), not reports.export: the latter would also open academic report
 * exports, which is not what this switch is for. Bulk invoice PDF is gated
 * by the option directly on its handler.
 */
const OPTION_PERMISSIONS: Record<FinanceVisibilityOption, readonly string[]> = {
  dashboard_summary: ["finance.dashboard.read"],
  debtors: ["finance.debtors.read"],
  invoices: ["invoice.read"],
  payments: ["payment.read"],
  receipts: ["payment.read"],
  reports_export: ["export.table"],
  record_payment: ["payment.record"],
  refunds: ["payment.refund"],
  student_credit: ["student-credit.adjust"],
};

export function financeVisibilityPermissions(
  options: readonly FinanceVisibilityOption[],
): string[] {
  const out = new Set<string>();
  for (const option of options) {
    for (const permission of OPTION_PERMISSIONS[option]) out.add(permission);
  }
  return [...out].sort();
}

/** Whether an option may satisfy `permission` on a handler marked with
 *  that option. */
export function financeOptionCoversPermission(
  option: FinanceVisibilityOption,
  permission: string,
): boolean {
  // Bulk invoice PDF keeps its invoice.read declaration; the option that
  // opens it for a granted viewer is reports_export.
  if (option === "reports_export" && permission === "invoice.read") return true;
  return OPTION_PERMISSIONS[option].includes(permission);
}

/**
 * Whether an admin's finance-visibility grant has switched student-credit
 * adjustments OFF for this person (Voclain, 2026-12-23).
 *
 * `student-credit.adjust` is held by owner (wildcard), admin and — by
 * default — bursar, so unlike the other options this one needs a deny
 * path, not just an open path: PermissionsGuard passes the bursar on role
 * permission alone, and the student-credit controller re-checks here.
 *
 * Precedence mirrors the rest of finance visibility: a person grant
 * overrides role grants completely; with no person grant, only a bursar
 * ROLE grant is authoritative for switching the default off (a leadership
 * role grant held alongside the bursar role must not silently remove a
 * bursar privilege). A grant that includes `student_credit` (FULL, or
 * CUSTOM with the tick) leaves adjustments on; any other explicit grant
 * (OFF / SUMMARY / READ_ONLY / CUSTOM without the tick) turns them off.
 * No grant at all = the default stays on. Owner/admin are exempt: an
 * admin turns the bursar off, never themselves.
 *
 * Note for grants set before this option existed (e.g. a bursar person
 * grant of CUSTOM [refunds]): that grant is now authoritative and turns
 * student-credit adjustments off until `student_credit` is ticked or the
 * grant is cleared. Student credit itself ships flag-off, so no school
 * loses a live privilege; the settings screen shows the tick.
 */
export function studentCreditAdjustDisabledByGrant(
  roleKeys: readonly string[],
  userId: string,
  grants: readonly FinanceVisibilityGrantLike[],
): boolean {
  if (roleKeys.includes("owner") || roleKeys.includes("admin")) return false;
  const person = grants.find((g) => g.subjectType === "USER" && g.userId === userId);
  const authoritative =
    person ??
    grants.find((g) => g.subjectType === "ROLE" && g.roleKey === "bursar" && roleKeys.includes("bursar"));
  if (!authoritative) return false;
  return !financeVisibilityOptionsForLevel(authoritative.level, authoritative.options).includes(
    "student_credit",
  );
}

// ─── Settings API contract ──────────────────────────────────────────────────

export const financeVisibilityOptionSchema = z.enum(FINANCE_VISIBILITY_OPTIONS);
export const financeVisibilityLevelSchema = z.enum(FINANCE_VISIBILITY_LEVELS);

export const setFinanceVisibilitySchema = z.object({
  subjectType: z.enum(["ROLE", "USER"]),
  /** Required when subjectType is ROLE. */
  roleKey: z.enum(FINANCE_VISIBILITY_ROLE_KEYS).optional(),
  /** Required when subjectType is USER. */
  userId: z.string().uuid().optional(),
  level: financeVisibilityLevelSchema,
  /** Ticked options; only read when level is CUSTOM. */
  options: z.array(financeVisibilityOptionSchema).max(FINANCE_VISIBILITY_OPTIONS.length).default([]),
});
export type SetFinanceVisibilityInput = z.infer<typeof setFinanceVisibilitySchema>;

export interface FinanceVisibilityGrantDto {
  subjectType: "ROLE" | "USER";
  roleKey: string | null;
  userId: string | null;
  level: FinanceVisibilityLevel;
  options: FinanceVisibilityOption[];
  updatedAt: string;
  updatedBy: string | null;
}

export interface FinanceVisibilityPersonDto {
  id: string;
  name: string;
  roleKeys: string[];
  /** Owner/admin/bursar: figures by default; a grant cannot switch figures
   *  off (for a bursar it can switch student-credit adjustments off). */
  isDefaultFinanceViewer: boolean;
  /** The person's own grant, if an admin set one. */
  grant: FinanceVisibilityGrantDto | null;
  /** What applies today after role/person resolution. */
  effectiveLevel: FinanceVisibilityLevel;
  effectiveOptions: FinanceVisibilityOption[];
}

export interface FinanceVisibilitySettingsDto {
  roles: Array<{
    roleKey: FinanceVisibilityRoleKey;
    label: string;
    grant: FinanceVisibilityGrantDto | null;
  }>;
  people: FinanceVisibilityPersonDto[];
}
