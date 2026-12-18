import type { AuthMeRoleDto } from "@school-kit/types";

// CP4 D32 — the one place the staff app asks about a ROLE rather than a
// permission, and why that is the rule applied rather than broken.
//
// Every tile and screen is offered on PERMISSION, so the phone never offers
// what the server would refuse. But `/teacher-scope/*` is gated server-side on
// the teacher ROLE (`assertUserActiveAndHasOneOf(["teacher"])` in
// TeacherScopeService), deliberately, and holding `*` does not get an owner
// past it. Asking "is this person a teacher?" by role is therefore the only
// way to ask "would the server accept this call?" — which is the question the
// permission rule exists to answer.
//
// Use this for teacher-scope surfaces ONLY. Anywhere the server gates on a
// permission, gate on that permission.

export function hasRole(roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined, key: string): boolean {
  return (roles ?? []).some((role) => role.key === key);
}

/** Whether the server will answer `/teacher-scope/*` for this person. */
export function isTeacher(roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined): boolean {
  return hasRole(roles, "teacher");
}

/**
 * Whether the server will answer the ADMIN student WRITE endpoints (create,
 * update, withdraw, graduate) for this person. Reads widened in Sprint 3 —
 * see canReadStudents below.
 */
export function isSchoolAdmin(roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined): boolean {
  return hasRole(roles, "owner") || hasRole(roles, "admin");
}

// ---------------------------------------------------------------------------
// Sprint 3 role expansion (Voclain, 2026-12-18): Principal / Head Teacher /
// Vice Principal / Assistant Head Teacher (oversight + deputies), HOD / Level
// Coordinator, Exam Officer, Guidance Counsellor and Secretary. The API
// widened its service-layer role gates for these duties; the phone must ask
// the SAME question the server asks, or a deputy is refused a screen the
// server would happily answer (the divergence this block fixes). Each helper
// mirrors one named API role list — keep them in sync with the service named
// in its comment. Permissions are still checked alongside, at the call site.

/** Oversight + deputy leadership appointments. */
export const OVERSIGHT_ROLE_KEYS = [
  "principal",
  "head_teacher",
  "vice_principal",
  "assistant_head_teacher",
] as const;

function hasAnyRole(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
  keys: readonly string[],
): boolean {
  return (roles ?? []).some((role) => keys.includes(role.key));
}

/**
 * Report-card approve/release/note/promotion — mirrors
 * REPORT_CARD_APPROVER_ROLES in report-card-workflow.service.ts. Also the
 * announcement create/withdraw gate in announcements.service.ts.
 */
export function isReportCardApprover(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
): boolean {
  return isSchoolAdmin(roles) || hasAnyRole(roles, OVERSIGHT_ROLE_KEYS);
}

/**
 * Discipline decide/list — mirrors discipline.service.ts decide gate
 * (owner/admin, oversight/deputies, Guidance Counsellor).
 */
export function isDisciplineDecider(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
): boolean {
  return isReportCardApprover(roles) || hasRole(roles, "guidance_counsellor");
}

/**
 * Results completeness read — mirrors OVERSIGHT_READ_ROLES in
 * completeness.service.ts (approvers plus HOD and Exam Officer, whose
 * collation/review duty is exactly this report).
 */
export function canReadCompleteness(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
): boolean {
  return (
    isReportCardApprover(roles) ||
    hasRole(roles, "hod_coordinator") ||
    hasRole(roles, "exam_officer")
  );
}

/**
 * Analytics summaries read — mirrors OVERSIGHT_READ_ROLES in
 * analytics.service.ts (approvers only; HOD/Exam get completeness, not
 * analytics).
 */
export function canReadAnalytics(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
): boolean {
  return isReportCardApprover(roles);
}

/**
 * Whole-school student list/detail read — mirrors STUDENT_READ_ROLES in
 * students.service.ts. Writes (add/update/withdraw/graduate) stay
 * owner/admin: isSchoolAdmin. A teacher holds student.read for their own
 * class lists only, so the permission alone must never open this screen.
 */
export function canReadStudents(
  roles: readonly Pick<AuthMeRoleDto, "key">[] | undefined,
): boolean {
  return (
    isReportCardApprover(roles) ||
    hasRole(roles, "exam_officer") ||
    hasRole(roles, "guidance_counsellor") ||
    hasRole(roles, "secretary")
  );
}
