// Least-scope setup permissions for a platform support session.
// Includes student CSV import (name/class/gender, DOB optional) and, since
// 2026-12-31, staff + parents onboarding (invite staff, staff/parent join
// links and their approval queues, invite existing guardians) so guided
// onboarding we promised a school does not wait on the owner doing it.
// Deliberately excludes: student records beyond that import and same-year
// TERM_ROLL (PromotionsService refuses year promotion/graduate/repeat/arm
// change for support), health, payroll (UsersService refuses support a
// salary and an administrator invite), finance
// transactions/invoices/payments, messaging, role changes/suspend/delete,
// guardian portal deactivate/reset, bank destination.
// Fee CATALOGUE (categories/items) is setup; charging/collecting is not.
export const SUPPORT_SETUP_PERMISSIONS = [
  "school.read", "school.update",
  "academic-year.read", "academic-year.create", "academic-year.update",
  "term.read", "term.create", "term.update",
  "class-level.read", "class-level.create", "class-level.update",
  "class-arm.read", "class-arm.create", "class-arm.update",
  "subject.read", "subject.create", "subject.update",
  "class-subject.read", "class-subject.create", "class-subject.update", "class-subject.delete",
  "fee-category.read", "fee-category.create", "fee-category.update",
  "fee-item.read", "fee-item.create", "fee-item.update",
  "student.import",
  "promotion.read", "promotion.commit",
  // Staff + parents onboarding only (routes below narrow this further:
  // no staff detail/activity, no role change, no guardian delete/portal
  // control, no teacher/guardian CSV import).
  "user.read", "user.invite",
  "guardian.read", "guardian.invite",
] as const;

// Deny-by-default route allowlist for support sessions. AuthGuard attaches
// support context; SupportScopeGuard (global) refuses every route not listed
// here, so a future owner/admin endpoint can never silently become reachable
// by a support session. Patterns are method + path with :id segments.
export const SUPPORT_SETUP_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ["GET", "/auth/me"],
  ["POST", "/platform-admin/support-access/exit"],
  ["GET", "/schools/me"],
  ["PATCH", "/schools/me"],
  ["POST", "/schools/me/logo"],
  ["GET", "/schools/me/logo-url"],
  // Admission-number settings are setup the import wizard depends on
  // (mode/format/order only; no student records are returned).
  ["GET", "/schools/me/admission-numbers"],
  ["PATCH", "/schools/me/admission-numbers"],
  ["GET", "/academic-years"], ["POST", "/academic-years"],
  ["GET", "/academic-years/:id"], ["PATCH", "/academic-years/:id"],
  ["POST", "/academic-years/:id/set-current"],
  ["GET", "/academic-years/:id/terms"], ["POST", "/academic-years/:id/terms"],
  ["GET", "/terms/:id"], ["PATCH", "/terms/:id"], ["POST", "/terms/:id/set-current"],
  ["GET", "/class-levels"], ["POST", "/class-levels"],
  ["GET", "/class-levels/:id"], ["PATCH", "/class-levels/:id"],
  ["GET", "/class-arms"], ["GET", "/class-levels/:id/class-arms"], ["POST", "/class-levels/:id/class-arms"],
  ["GET", "/class-arms/:id"], ["PATCH", "/class-arms/:id"],
  ["GET", "/subjects"], ["POST", "/subjects"], ["POST", "/subjects/bulk"],
  ["GET", "/subjects/:id"], ["PATCH", "/subjects/:id"],
  ["GET", "/class-levels/:id/class-subjects"], ["POST", "/class-levels/:id/class-subjects"],
  ["POST", "/class-levels/:id/class-subjects/bulk"],
  ["GET", "/class-subjects/:id"], ["PATCH", "/class-subjects/:id"],
  ["GET", "/fee-categories"], ["POST", "/fee-categories"],
  ["GET", "/fee-categories/:id"], ["PATCH", "/fee-categories/:id"],
  ["GET", "/fee-items"], ["POST", "/fee-items"], ["POST", "/fee-items/band"],
  ["GET", "/fee-items/:id"], ["PATCH", "/fee-items/:id"],
  // Student CSV import lifecycle only. Guardian/teacher uploads and job
  // deletion stay excluded; ImportsService also refuses non-STUDENTS jobs
  // for support sessions on these shared :id routes.
  ["POST", "/imports/students/upload"],
  ["POST", "/imports/:id/mapping"],
  ["POST", "/imports/:id/commit"],
  ["GET", "/imports/:id"],
  ["GET", "/imports/:id/bad-rows.csv"],
  ["GET", "/imports/:id/error-report.csv"],
  // Bring students forward, TERM_ROLL only — enforced in PromotionsService
  // (same academic year, same arm, PROMOTE/EXCLUDE only), not by route alone.
  ["GET", "/promotions/preview"],
  ["POST", "/promotions/commit"],
  // Staff onboarding: directory list + invitations + join link queue.
  // Detail/activity/roles/suspend/reactivate/sessions stay excluded, as
  // does teacher CSV import. UsersService refuses support an
  // administrator invite and any salary (payroll stays excluded).
  ["GET", "/staff"],
  ["GET", "/users"], ["GET", "/users/invitations"],
  ["POST", "/users/invite"],
  ["POST", "/users/invitations/:id/resend"],
  ["POST", "/users/invitations/:id/revoke"],
  ["POST", "/staff-join/links"], ["GET", "/staff-join/links"],
  ["POST", "/staff-join/links/:id/revoke"],
  ["GET", "/staff-join/requests"],
  ["POST", "/staff-join/requests/:id/approve"],
  ["POST", "/staff-join/requests/:id/reject"],
  // Parents onboarding: guardian roster + invite/resend/revoke + parent
  // join link queue (incl. bulk-approve strong and unlink of a wrong
  // approval). Guardian create/update/delete, student linking, portal
  // deactivate/reactivate/password-reset and guardian CSV import stay
  // excluded — parents arrive through the join link approval, which
  // creates/links the guardian in that one audited transaction.
  ["GET", "/guardians"],
  ["POST", "/guardians/:id/invite"],
  ["POST", "/guardians/:id/invite/resend"],
  ["POST", "/guardians/:id/invite/revoke"],
  ["POST", "/parent-join/links"], ["GET", "/parent-join/links"],
  ["POST", "/parent-join/links/:id/revoke"],
  ["GET", "/parent-join/requests"],
  ["POST", "/parent-join/requests/bulk-approve-strong"],
  ["POST", "/parent-join/requests/:id/approve"],
  ["POST", "/parent-join/requests/:id/reject"],
  ["POST", "/parent-join/requests/:id/unlink"],
];

export function supportRouteAllowed(method: string, path: string): boolean {
  const clean = path.split("?")[0].replace(/\/+$/, "") || "/";
  // Strip global prefix /api/v1 if present.
  const p = clean.replace(/^\/api\/v1/, "");
  return SUPPORT_SETUP_ROUTES.some(([m, pattern]) => {
    if (m !== method.toUpperCase()) return false;
    const pp = pattern.split("/"); const ap = p.split("/");
    return pp.length === ap.length && pp.every((seg, i) => seg.startsWith(":") || seg === ap[i]);
  });
}
