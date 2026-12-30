import { hasPermission } from "@/lib/auth/has-permission";
import { PRIMARY_TASKS, type PrimaryTaskKey } from "./nav-items";

// The dashboard header's day-to-day pills.
//
// Pure resolver with a sibling .spec.ts, same shape as quick-actions.ts: the
// permission gating is the only branching here, and apps/web has no DOM test
// setup by deliberate choice (vitest.config.ts).
//
// Every destination and gate below was verified against the running app rather
// than assumed — see the notes on each.

export type DashboardActionKey =
  | "take-attendance"
  | "record-payment"
  | "students"
  | "parents"
  | "messages"
  | "fees"
  | "classes"
  | "add-student"
  | "announcements"
  | "staff";

export interface DashboardAction {
  key: DashboardActionKey;
  label: string;
  href: string;
  permission: string;
  /** The primary call to action gets filled styling; the others are outline. */
  emphasis: "primary" | "secondary";
}

// Attendance, payments and add-student come from PRIMARY_TASKS (shared with the search dialog,
// which keeps their long names). On the dashboard a shorter label reads better
// in a two-column grid, so Take attendance shows as "Attendance".
const DASHBOARD_LABELS: Partial<Record<PrimaryTaskKey, string>> = {
  "take-attendance": "Attendance",
  "record-payment": "Payments",
};

// The dashboard pills are the school's day-to-day buttons (owner,
// 2026-12-30): attendance, money in, students, parents, messages — then
// fees, classes, adding a student, notices and staff. Seasonal work
// (enter scores, report cards, timetable, admissions) is NOT a pill: it
// stays in the menu and in search (PRIMARY_TASKS), so the dashboard does
// not train owners that setup/seasonal pages are the daily job. Each pill
// reuses the permission its nav item already requires, so a role never
// sees a button that would 403.
const EXTRA_ACTIONS: DashboardAction[] = [
  { key: "students", label: "Students", href: "/students", permission: "student.read", emphasis: "secondary" },
  { key: "parents", label: "Parents", href: "/guardians", permission: "guardian.read", emphasis: "secondary" },
  { key: "messages", label: "Messages", href: "/messages", permission: "messages.read", emphasis: "secondary" },
  { key: "fees", label: "Fees", href: "/finance/dashboard", permission: "finance.dashboard.read", emphasis: "secondary" },
  { key: "classes", label: "Classes", href: "/enrollments", permission: "enrollment.read", emphasis: "secondary" },
  { key: "announcements", label: "Notices", href: "/announcements", permission: "announcement.create", emphasis: "secondary" },
  { key: "staff", label: "Staff", href: "/staff", permission: "user.read", emphasis: "secondary" },
];

// Order is the mobile order too: the first five pills are the daily five
// (attendance, payments, students, parents, messages).
const byKey = (key: DashboardActionKey) => EXTRA_ACTIONS.find((a) => a.key === key)!;
const primary = (key: Exclude<PrimaryTaskKey, "enter-scores">): DashboardAction => {
  const t = PRIMARY_TASKS.find((x) => x.key === key)!;
  return { key: t.key as DashboardActionKey, label: DASHBOARD_LABELS[t.key] ?? t.label, href: t.href, permission: t.permission, emphasis: t.emphasis };
};
const ACTIONS: DashboardAction[] = [
  primary("take-attendance"),
  primary("record-payment"),
  byKey("students"),
  byKey("parents"),
  byKey("messages"),
  byKey("fees"),
  byKey("classes"),
  primary("add-student"),
  byKey("announcements"),
  byKey("staff"),
];

/**
 * Filters the actions to what this user can actually do.
 *
 * Owner holds the "*" wildcard (verified live: /auth/me returns exactly one
 * permission for an owner), so the gates below are load-bearing for ADMIN and
 * BURSAR rather than for owner. Bursar's explicit grant includes
 * payment.record but neither insight.read nor student.create — so a bursar
 * sees Record Fee alone, which is the gate doing real work.
 */
export function resolveDashboardActions(permissions: string[], selectedModules?: string[]): DashboardAction[] {
  return ACTIONS.filter(
    (a) =>
      hasPermission(permissions, a.permission) &&
      (!selectedModules || taskModule(a.key) === null || selectedModules.includes(taskModule(a.key)!)),
  );
}

function taskModule(key: DashboardActionKey): string | null {
  if (key === "take-attendance") return "attendance";
  if (key === "record-payment") return "fees";
  if (key === "add-student" || key === "students" || key === "classes") return "students";
  if (key === "messages" || key === "announcements" || key === "parents") return "parent-communication";
  if (key === "fees") return "fees";
  return null; // Staff has no module switch in the menu either.
}
