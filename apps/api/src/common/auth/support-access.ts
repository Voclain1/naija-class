// Least-scope setup permissions for a platform support session.
// Includes student CSV import only (name/class/gender, DOB optional) so
// guided onboarding does not wait on an owner invite. Deliberately excludes:
// student/guardian records beyond that import and same-year TERM_ROLL
// (PromotionsService refuses year promotion/graduate/repeat/arm change
// for support), health, payroll, finance
// transactions/invoices/payments, messaging, roles/users, bank destination.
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
