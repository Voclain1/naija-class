// Permission strings. Canonical source — referenced by:
//   - apps/api guards (`@Permissions(...)`)
//   - packages/db seed (system role permission lists)
//
// Phases extend this list as new resources land. The `*` wildcard is a magic
// value used by the `owner` role to mean "every permission."

export const PHASE_0_PERMISSIONS = [
  "school.read",
  "school.update",
  "branch.read",
  "branch.create",
  "branch.update",
  "branch.delete",
  "user.read",
  "user.invite",
  "user.update",
  "user.deactivate",
  "role.read",
  "role.update",
  "audit.read",
] as const;

// Phase 1 canonical permission rollup. Slice 13 consolidates here every
// permission string introduced across slices 1–12 — the earlier slices landed
// their strings as reference-only `PHASE_1_SLICE_N_PERMISSIONS` constants (or,
// for slices 1/2/5 and the AI-foundation reads, did not land them at all),
// deferring the load-bearing wiring to this one auditable diff (per the
// slice-13 entry in docs/modules/phase-1.md). This array is now the single
// source of truth — it is granted to the `admin` role (minus the owner-only
// deletes) in packages/db/prisma/seed-data.ts and enforced by the
// PermissionsGuard. Mirrors docs/modules/phase-1.md "RBAC implementation →
// New permission strings".
//
// Notes carried forward from the per-slice constants:
//   - `class-subject.update` is a slice-3 addition over the spec enumeration:
//     the matrix UI's PATCH-isCore endpoint needs a permission to gate against
//     (modelling the toggle as delete+create was ruled out).
//   - `student.delete` is intentionally absent — owner-only hard-delete on
//     history-bearing tables is deferred; withdraw/graduate/reactivate are the
//     modelled lifecycle exits, gated by `student.deactivate`.
//   - `teacher-profile.self.*` is the teacher self-service surface
//     (GET/PATCH /teacher-profiles/me), granted to the `teacher` role.
//   - `*.delete` on history-bearing tables (academic-year, term, enrollment)
//     is owner-only — see OWNER_ONLY_PERMISSIONS below. teacher-assignment /
//     teacher-profile / guardian / class-* deletes are admin-scoped (they
//     leave history in audit_logs).
export const PHASE_1_PERMISSIONS = [
  // Academic structure
  "academic-year.read",
  "academic-year.create",
  "academic-year.update",
  "academic-year.delete",
  "term.read",
  "term.create",
  "term.update",
  "term.delete",
  "class-level.read",
  "class-level.create",
  "class-level.update",
  "class-level.delete",
  "class-arm.read",
  "class-arm.create",
  "class-arm.update",
  "class-arm.delete",
  "subject.read",
  "subject.create",
  "subject.update",
  "subject.delete",
  "class-subject.read",
  "class-subject.create",
  "class-subject.update",
  "class-subject.delete",
  "teacher-assignment.read",
  "teacher-assignment.create",
  "teacher-assignment.update",
  "teacher-assignment.delete",

  // Roster
  "student.read",
  "student.create",
  "student.update",
  "student.deactivate",
  "student.import",
  "guardian.read",
  "guardian.create",
  "guardian.update",
  "guardian.delete",
  "guardian.import",
  "enrollment.read",
  "enrollment.create",
  "enrollment.update",
  "enrollment.delete",

  // Staff
  "teacher-profile.read",
  "teacher-profile.create",
  "teacher-profile.update",
  "teacher-profile.delete",
  "teacher.import",
  "teacher-profile.self.read",
  "teacher-profile.self.update",

  // AI foundation (Phase 5 extends)
  "mastery.read",
  "ai-interaction.read",
] as const;

// History-bearing hard-deletes are owner-only. The `admin` role seed is the
// Phase 1 rollup MINUS these; the PermissionsGuard then denies admin on the
// delete endpoints (owner passes via the `*` wildcard). `student.delete` is
// not listed because it is not a permission at all (no endpoint exposed it).
export const OWNER_ONLY_PERMISSIONS = [
  "academic-year.delete",
  "term.delete",
  "enrollment.delete",
  "messaging-wallet.top-up",
  "messaging-whatsapp.manage",
  "messaging-paid.manage",
] as const;

// Phase 2 / Slice 1 — grading configuration permissions. REFERENCE-ONLY for
// now: this constant is NOT yet spread into ALL_PERMISSIONS, NOT granted to any
// seeded role, and NOT enforced by a guard. The grading controller gates via
// assertUserActiveAndHasOneOf(['owner','admin']) at the service layer (the
// slice-1-era pattern), exactly as Phase 1 slice 1 did before the slice-13
// PermissionsGuard retrofit. The Phase 2 RBAC rollup (slice 9) consolidates
// every PHASE_2_SLICE_N constant, spreads them into ALL_PERMISSIONS, grants
// them to admin in the seed + a data migration, and wires @Permissions onto
// these handlers — mirroring the Phase 1 slice-13 rollup. Landing the strings
// here now keeps them discoverable for that diff.
export const PHASE_2_SLICE_1_PERMISSIONS = [
  "grading-scheme.read",
  "grading-scheme.update",
  "grading-component.read",
  "grading-component.create",
  "grading-component.update",
  "grading-component.delete",
  "grade-boundary.read",
  "grade-boundary.update",
] as const;

// Phase 2 / Slice 2 — assessment score-entry permissions. REFERENCE-ONLY (not
// in ALL_PERMISSIONS, not granted to a role, not guarded) until the slice-9
// rollup, exactly like PHASE_2_SLICE_1_PERMISSIONS. The slice-2 controllers
// (cp2/cp3) gate via assertUserActiveAndHasOneOf(['owner','admin','teacher'])
// with the teacher-scope pre-check; admins/owners are unscoped. `assessment.aggregate`
// is intentionally absent here — it belongs to slice 4's aggregation pass.
export const PHASE_2_SLICE_2_PERMISSIONS = [
  "assessment.read",
  "assessment-score.create",
  "assessment-score.update",
  "assessment.sign-off",
] as const;

// Phase 2 / Slice 4 — position aggregation. REFERENCE-ONLY (slice 9 rollup).
// The aggregation endpoints gate via the service (owner/admin OR the arm's form
// teacher), not @Permissions, until the slice-9 PermissionsGuard retrofit.
export const PHASE_2_SLICE_4_PERMISSIONS = ["assessment.aggregate"] as const;

// Phase 2 / Slice 5 — report cards. REFERENCE-ONLY (slice 9 rollup). build/render
// gate to owner/admin in the service; reads to owner/admin OR the arm's form
// teacher. `report-card.release` lands here for cohesion though the release
// transition itself is slice 6.
export const PHASE_2_SLICE_5_PERMISSIONS = [
  "report-card.read",
  "report-card.build",
  "report-card.render",
  "report-card.release",
  "report-card.comment",
] as const;

// Phase 2 / Slice 7 — daily attendance. REFERENCE-ONLY (slice 9 rollup). Both
// mark and read gate to owner/admin OR the arm's FORM teacher in the service; a
// subject teacher of the arm is forbidden (subject-period attendance is slice 8).
export const PHASE_2_SLICE_7_PERMISSIONS = ["attendance.mark", "attendance.read"] as const;

// Phase 2 canonical permission rollup (slice 9). Synthesized from the spec's
// "RBAC implementation → New permission strings" list (docs/modules/phase-2.md),
// NOT mechanically concatenated from the per-slice reference consts above —
// slices 3/6/8 emitted no const, slice 2 omitted `assessment-score.read`, and
// slice 5's `report-card.render` is not a permission (render is a build/release
// side-effect, gated by `report-card.build`). This array is now the single
// source of truth: spread into ALL_PERMISSIONS below, granted to admin (minus
// the owner-only reopen) + teacher (the subset) in
// packages/db/prisma/seed-data.ts, enforced by PermissionsGuard, and applied to
// existing/CI DBs by the 20260609..._phase_2_slice_9_rbac_rollup data migration.
// The per-slice PHASE_2_SLICE_N_PERMISSIONS consts above are superseded by this
// and kept only as historical reference.
export const PHASE_2_PERMISSIONS = [
  // Grading configuration
  "grading-scheme.read",
  "grading-scheme.update",
  "grading-component.read",
  "grading-component.create",
  "grading-component.update",
  "grading-component.delete",
  "grade-boundary.read",
  "grade-boundary.update",

  // Assessment
  "assessment.read",
  "assessment-score.read",
  "assessment-score.create",
  "assessment-score.update",
  "assessment.sign-off",
  "assessment.aggregate",

  // Attendance (daily, universal)
  "attendance.read",
  "attendance.mark",

  // Subject-period attendance (opt-in)
  "subject-attendance.read",
  "subject-attendance.mark",

  // Report cards + approval workflow
  "report-card.read",
  "report-card.build",
  "report-card.form-review",
  "report-card.principal-approve",
  "report-card.release",
  "report-card.reopen",
  "report-card.comment",
] as const;

// Owner-only Phase 2 permission — reopening a RELEASED arm (audited rollback to
// DRAFT). Admin gets every Phase 2 permission EXCEPT this. Mirrors
// OWNER_ONLY_PERMISSIONS for Phase 1.
export const PHASE_2_OWNER_ONLY_PERMISSIONS = ["report-card.reopen"] as const;

// Phase 3 auth-hardening permissions. `auth.2fa.manage` lets a user enrol,
// verify, and disable their own TOTP 2FA — owner-only so that only the school
// owner can gate their own account with a second factor. `auth.2fa.read` lets
// admin view 2FA status on the user list (CP2 admin surface). Owner gets both
// via the '*' wildcard; admin gets only auth.2fa.read (see
// PHASE_3_OWNER_ONLY_PERMISSIONS + system-roles seed).
//
// Fee catalog permissions (slice 4) are admin-accessible with no owner-only
// restriction in this slice.
//
// billing.delete (retired, slice 15 close-out): ARCHITECTURE.md's original
// permissions matrix and early phase-3.md drafts named a coarse
// "billing.delete" owner-only gate for "hard-delete of finance records." By
// slice 15 every actual finance hard-delete (fee-category.delete,
// fee-item.delete, expense-category.delete, expense.delete,
// payment-plan.delete) already existed as its own granular, admin-accessible
// permission — locked decisions from slices 4/9/13, each explicitly asserted
// "no owner-only restriction" in permissions-coverage.spec.ts. billing.delete
// was never wired to an endpoint; it was a placeholder the granular design
// superseded without anyone circling back to the docs. Slice 15 retires the
// placeholder rather than adding an unused permission string or retrofitting
// owner-only onto three already-shipped, already-tested admin-accessible
// deletes. See ARCHITECTURE.md §permissions-matrix and phase-3.md's RBAC
// table / acceptance criterion #12 for the corresponding doc update.
export const PHASE_3_PERMISSIONS = [
  "auth.2fa.manage",
  "auth.2fa.read",

  // Slice 4 — fee catalog
  "fee-category.read",
  "fee-category.create",
  "fee-category.update",
  "fee-category.delete",
  "fee-item.read",
  "fee-item.create",
  "fee-item.update",
  "fee-item.delete",

  // Slice 5 — discount rules (manual per-student assignment)
  "discount-rule.read",
  "discount-rule.create",
  "discount-rule.update",
  "discount-rule.deactivate",

  // Slice 6 — invoices (snapshot-on-issue)
  "invoice.read",
  "invoice.issue",
  "invoice.cancel",
  "invoice.adjust",
  "invoice.adjust.approve",

  // Slice 7 — manual payment recording + receipts
  "payment.read",
  "payment.record",

  // Slice 11 — refunds (owner + admin only; bursar excluded — highest-trust mutation)
  "payment.refund",

  // Slice 9 — installment plans
  // No payment-plan.update — plans are immutable; replace = delete + create.
  "payment-plan.create",
  "payment-plan.read",
  "payment-plan.delete",

  // Slice 10 — debtor list + email reminders
  "finance.debtors.read",
  "finance.debtors.remind",

  // Slice 12 — BVN capture/reveal (owner + admin only; bursar excluded —
  // mirrors payment.refund, the highest-trust read/write in the payroll
  // surface). The /users/me/bvn* self-service routes need no permission
  // string — every authenticated user manages their own BVN regardless of role.
  "staff-bvn.manage-others",
  "staff-bvn.read",
  "staff-bvn.reveal",
  // HR core Phase 1 — employee records are sensitive; owner/admin only via
  // the catalog spread (admin minus owner-only), never teacher/bursar.
  "hr.read",
  "hr.manage",

  // Slice 13 — expense tracking. No owner-only restriction (unlike
  // payment.refund/staff-bvn.reveal, this isn't a highest-trust surface).
  "expense-category.read",
  "expense-category.create",
  "expense-category.update",
  "expense-category.delete",
  "expense.read",
  "expense.create",
  "expense.update",
  "expense.delete",

  // Slice 14 — finance dashboard. Read-only aggregation, not a highest-trust
  // surface — no owner-only restriction.
  "finance.dashboard.read",

  // Slice 12 CP3/CP4 — payroll. payroll.read/process cover the routine
  // run (create/update/approve/payslip) and are bursar-accessible.
  // payroll.transfer (moving real money to a bank account) mirrors
  // payment.refund/staff-bvn.reveal — admin+owner only, bursar excluded.
  // No separate payroll.approve string: the approve transition is gated
  // by payroll.process, same as create/update.
  "payroll.read",
  "payroll.process",
  "payroll.transfer",
] as const;

export const PHASE_3_OWNER_ONLY_PERMISSIONS = ["auth.2fa.manage"] as const;

// Phase 4 / Slice 2 — guardian portal auth. guardian.invite is the only
// admin-facing action this slice adds; the portal-side endpoints
// (POST /portal/login, GET/POST /portal/invitations/:token[/accept]) are
// PUBLIC (pre-auth, same as staff's /invitations/:token) and carry no
// @Permissions — asserted via toBeUndefined() in permissions-coverage.spec.ts,
// the same documented-exception pattern used for the Paystack webhook.
//
// Phase 4 / Slice 6 — notifications. notification-preferences.read/update
// gate the school-level channel-toggle settings screen. Not a highest-trust
// surface (no owner-only restriction) — same reasoning as grading-scheme.*.
export const PHASE_4_PERMISSIONS = [
  "guardian.invite",
  "notification-preferences.read",
  "notification-preferences.update",
] as const;

// Visual/UX overhaul initiative — admin dashboard rebuild. Not tied to a
// numbered Phase (Phase 4 is closed; Phase 5 is the AI layer). Cross-module
// read-only aggregation (enrollment, finance, attendance, report cards,
// invitations) — same "not a highest-trust surface" reasoning as
// finance.dashboard.read, so no owner-only carve-out; admin gets it via the
// ALL_PERMISSIONS-minus-owner-only assembly in packages/db/src/seeds/system-roles.ts.
export const ADMIN_DASHBOARD_PERMISSIONS = ["dashboard.read"] as const;

// Finance visibility (2026-12-19, Voclain): who may see the school's money.
// Owner/admin manage the per-role / per-person grants in Settings; the
// grant itself is resolved per request by PermissionsGuard (see
// finance/finance-visibility.dto.ts). Bursar never holds this: deciding who
// else sees finance is an owner/admin decision.
export const FINANCE_VISIBILITY_PERMISSIONS = ["finance-visibility.manage"] as const;

// Staff attendance (2026-12-19): employee clock-in/out with leadership
// visibility. clock = own record only, granted to every system staff
// role in the seed/migration; read = whole-school day list (admin +
// oversight/deputy bundles below; owner by wildcard); manage =
// corrections, Principal/Head Teacher and admin only — deputies read
// only. Not student `attendance.*`, not Smart Attendance `presence.*`.
export const STAFF_ATTENDANCE_PERMISSIONS = [
  "staff-attendance.clock",
  "staff-attendance.read",
  "staff-attendance.manage",
] as const;
export const STAFF_ATTENDANCE_CLOCK_PERMISSIONS = ["staff-attendance.clock"] as const;

// HR Phase 2 leave: request = own leave only, every staff role (like clock);
// approve = owner/admin/Principal/Head/deputies, no pay/salary/bank access.
export const HR_LEAVE_PERMISSIONS = ["hr.leave.request", "hr.leave.approve"] as const;
export const HR_LEAVE_REQUEST_PERMISSIONS = ["hr.leave.request"] as const;

// School oversight (Sprint 3 expansion, Voclain 2026-12-18): Principal and
// Head Teacher are appointment roles held alongside a main role. Their duty
// is whole-school oversight and leadership decisions, not running finance,
// payroll, staff access or settings: the dashboard aggregates (NO fees
// summary since 2026-12-19 — finance figures are owner/admin/bursar only
// unless an admin enables them per role/person, see
// FINANCE_VISIBILITY_PERMISSIONS above), students/classes read whole-school, attendance oversight
// incl. marking/correcting any register (exceptions), report-card principal
// approval + release, completeness/analytics/insight read, behaviour
// decide, announcements, timetable read, admissions read + review (never
// applicant documents, offer/reject or Admit — see ADMISSION_PERMISSIONS),
// staff list read, parent messages incl. flagged oversight, and changing
// the grading scheme (components/weights/boundaries — Sprint 3 defaults,
// Voclain 2026-12-18: Exam Officer, Principal and Head Teacher can; the
// HOD reviews/flags only and deputies are read-only on the scheme).
// Head Teacher oversight is WHOLE-SCHOOL by default: a stage restriction
// (nursery/primary only) applies only where a school has explicitly
// assigned one — there is no narrow default and no stage model silently
// narrowing this bundle. Deliberately NOT: finance write/payroll,
// user/role writes, school settings, health records,
// reports.teacher-activity/export, timetable.manage, term writes, reopen.
// Smart Attendance presence (2026-12-19 decision): Principal/Head hold
// presence.read + presence.review (see staff/student gate presence and
// correct/review it, mirroring attendance.mark whole-school) but NOT
// presence.export (bulk export stays owner/admin, like
// reports.teacher-activity/export). Gate arrival is not classroom
// attendance and a missing scan is not absence. Kept IN SYNC with
// prisma/migrations/20270321120000_presence_role_grants.
export const SCHOOL_OVERSIGHT_PERMISSIONS = [
  "dashboard.read",
  "student.read",
  "guardian.read",
  "enrollment.read",
  "class-arm.read",
  "class-level.read",
  "subject.read",
  "class-subject.read",
  "academic-year.read",
  "term.read",
  "attendance.read",
  "attendance.mark",
  "staff-attendance.clock",
  "staff-attendance.read",
  "staff-attendance.manage",
  "hr.leave.request",
  "hr.leave.approve",
  "presence.read",
  "presence.review",
  "timetable.read",
  "report-card.read",
  "report-card.principal-approve",
  "report-card.release",
  "report-card.comment",
  "reports.completeness.read",
  "reports.analytics.read",
  "insight.read",
  "behaviour.read",
  "behaviour.decide",
  "announcement.read",
  "announcement.create",
  "calendar-event.read",
  "admission.read",
  "admission.review",
  "user.read",
  "messages.read",
  "messages.reply",
  "messages.start",
  "messages.oversee",
  "grading-scheme.read",
  "grading-scheme.update",
  "grading-component.read",
  "grading-component.create",
  "grading-component.update",
  "grading-component.delete",
  "grade-boundary.read",
  "grade-boundary.update",
] as const;

// Deputy oversight (Vice Principal / Assistant Head Teacher), CONFIRMED
// scope (Voclain, 2026-12-18): deputies carry the leadership functions —
// report-card principal-approve + release, behaviour.decide, in-app
// announcement.create, attendance oversight/exceptions (attendance.mark),
// admissions review (admission.review, never applicant documents) and
// parent-message reply/start, admissions review with no offer/reject,
// attendance mark/correct whole-school, urgent in-app announcements
// (withdraw own only, no mass email), and report-card approve/release.
// Exactly SCHOOL_OVERSIGHT_PERMISSIONS minus insight.read (AI spend +
// at-risk lists), messages.oversee (flagged safeguarding threads stay
// owner/admin/Principal/Head), staff-attendance.manage corrections
// (deputies read the staff day list only), presence.review (deputies see
// gate presence read-only — presence.read — corrections/offline reviews
// stay owner/admin/Principal/Head, 2026-12-19) and every grading-scheme
// WRITE (deputies
// read the scheme; changing it is Exam Officer/Principal/Head — Sprint 3
// defaults, Voclain 2026-12-18). Promotion status and the principal's
// note are likewise Principal/Head-only: deputies hold the shared
// report-card.principal-approve/comment permissions for approve/release,
// and the workflow service narrows those two actions by role. The service
// layer further narrows announcement.create: mass email, the public
// website and withdrawing someone else's announcement stay
// Principal/Head (owner/admin).
// No fees write, payroll, staff-access writes or school settings.
// Asserted as oversight-minus-exclusions in staff-authority.spec.ts so the
// two bundles cannot drift apart.
export const DEPUTY_OVERSIGHT_PERMISSIONS = [
  "dashboard.read",
  "student.read",
  "guardian.read",
  "enrollment.read",
  "class-arm.read",
  "class-level.read",
  "subject.read",
  "class-subject.read",
  "academic-year.read",
  "term.read",
  "attendance.read",
  "attendance.mark",
  "staff-attendance.clock",
  "staff-attendance.read",
  "hr.leave.request",
  "hr.leave.approve",
  "presence.read",
  "timetable.read",
  "report-card.read",
  "report-card.principal-approve",
  "report-card.release",
  "report-card.comment",
  "reports.completeness.read",
  "reports.analytics.read",
  "behaviour.read",
  "behaviour.decide",
  "announcement.read",
  "announcement.create",
  "calendar-event.read",
  "admission.read",
  "admission.review",
  "user.read",
  "messages.read",
  "messages.reply",
  "messages.start",
  "grading-scheme.read",
  "grading-component.read",
  "grade-boundary.read",
] as const;

// Sprint 3 role expansion (Voclain, 2026-12-18): Assistant Head Teacher
// carries DEPUTY_OVERSIGHT_PERMISSIONS like Vice Principal. The bundles
// below are appointment/base duties, least-privilege: no finance write,
// payroll, staff-access writes or school settings in any of them.
//
// HOD / Level Coordinator: review and flag scores/results completeness
// for their area. Reviewing/flagging NEVER includes changing the grading
// scheme: no grading-scheme.update, grading-component writes or
// grade-boundary.update (those are Exam Officer/Principal/Head — Sprint 3
// defaults, Voclain 2026-12-18); the scheme itself is read-only here.
// LIMITATION (honest): there is no department/level assignment model
// yet, so subject/level scoping cannot be enforced server-side; the grant
// is read/review only and student lists stay gated to oversight/admin
// (a teacher main role remains scoped to their own arms/subjects).
export const HOD_COORDINATOR_PERMISSIONS = [
  "assessment.read", "assessment-score.read", "report-card.read",
  "report-card.form-review", "reports.completeness.read",
  "grading-scheme.read", "grading-component.read", "grade-boundary.read",
  "subject.read", "class-subject.read", "class-arm.read", "class-level.read",
  "academic-year.read", "term.read", "timetable.read",
  "announcement.read", "calendar-event.read", "export.table",
] as const;

// Exam Officer: exams/CBT/results collation, including changing the
// grading scheme (components/weights/boundaries — Sprint 3 defaults,
// Voclain 2026-12-18; the HOD reviews/flags only). Question generate (AI
// spend) and result PINs stay owner/admin. The academic-changes service
// still refuses non-grading academic changes (term/structure/restore)
// for this role: grading-scheme.update alone does not unlock them.
export const EXAM_OFFICER_PERMISSIONS = [
  "cbt.read", "cbt.manage", "exam-paper.read", "exam-paper.write",
  "exam-paper.finalise", "question.read", "question.write", "question.approve",
  "assessment.read", "assessment-score.read", "assessment.aggregate",
  "grading-scheme.read", "grading-scheme.update",
  "grading-component.read", "grading-component.create",
  "grading-component.update", "grading-component.delete",
  "grade-boundary.read", "grade-boundary.update",
  "report-card.read", "reports.completeness.read",
  "subject.read", "class-subject.read", "class-arm.read", "class-level.read",
  "academic-year.read", "term.read", "student.read", "enrollment.read",
  "announcement.read", "calendar-event.read", "export.table",
] as const;

// Guidance Counsellor: behaviour/welfare cases. Passing a case on is
// only to the Principal, Head Teacher, a deputy, or the student's own
// class teacher, always with a recorded reason (discipline pass-to,
// Sprint 3 defaults, Voclain 2026-12-18). No health records
// (health_officer only), no fees.
export const GUIDANCE_COUNSELLOR_PERMISSIONS = [
  "behaviour.read", "behaviour.create", "behaviour.decide",
  "student.read", "guardian.read", "enrollment.read", "class-arm.read",
  "class-level.read", "term.read", "academic-year.read",
  "messages.read", "messages.reply", "messages.start",
  "announcement.read", "calendar-event.read", "export.table",
] as const;

// Secretary / Admin Officer (base role): front-office records. Announcement
// CREATE is deliberately not granted: there is no draft state, creating
// sends — drafting for leadership is a documented follow-up, not faked.
export const SECRETARY_PERMISSIONS = [
  "student.read", "student.photo.update", "student.photo.approve", "guardian.read", "enrollment.read", "admission.read",
  "class-arm.read", "class-level.read", "subject.read", "class-subject.read",
  "academic-year.read", "term.read", "user.read",
  "messages.read", "messages.reply", "messages.start",
  "calendar-event.read",
  "announcement.read", "export.table",
] as const;

// Paystack assisted setup (2026-08-15) — cross-cutting initiative, not a
// numbered Phase, so it gets its own descriptively-named constant per
// CLAUDE.md's "Permission naming for work that isn't a numbered Phase".
//
// School side only. The platform-admin half of this feature is gated by
// PlatformAdminGuard's is_platform_admin check, which is a different
// mechanism entirely — platform admins hold no school-scoped roles.
//
// Bursar is deliberately NOT granted these in the seed even though this is
// finance-adjacent: submitting bank details commits the school to where its
// fee income lands, which is an owner/admin decision. Same reasoning that
// keeps guardian.invite off the bursar role.
export const PAYSTACK_SETUP_PERMISSIONS = [
  "paystack-setup.read",
  "paystack-setup.request",
] as const;

// Phase 5 — AI layer. Landed REFERENCE-ONLY in slice 1 CP2 (pure
// infrastructure, zero HTTP surface); PROMOTED in slice 2, which ships the
// lesson-plan endpoints. This is the same rollup pattern as Phase 2 slice 9
// and Phase 1 slice 13: spread into ALL_PERMISSIONS, granted in the seed AND
// in a data migration for existing schools, and enforced by @Permissions on
// the handlers.
//
// lesson-plan.* is teacher-facing by definition — a lesson plan generator only
// admins could use would have no users — so `teacher` gets the full CRUD set
// (see PHASE_5_TEACHER_PERMISSIONS below).
//
// ai-usage.read is deliberately NOT in the teacher set: it exposes
// school-level AI spend and remaining budget, which is operator information,
// not teaching workflow. The budget VALUE is set platform-side (there is no
// plan/tier concept in the product code — see School.aiMonthlyTokenBudget), so
// there is no school-facing ai-budget.update counterpart at all.
export const PHASE_5_PERMISSIONS = [
  "lesson-plan.read",
  "lesson-plan.create",
  "lesson-plan.update",
  "lesson-plan.delete",
  "ai-usage.read",
  // Slice 3 — report-card subject comments. Two permissions, not one,
  // because the two actions have genuinely different stakes: `.generate`
  // spends the school's AI budget (a whole arm is one call per student), while
  // `.write` puts text into a student's permanent termly record. A school that
  // wants comments drafted centrally but accepted by the subject teacher can
  // express that with these two; a single `report-card-comment.manage` could
  // not.
  "report-card-comment.generate",
  "report-card-comment.write",
  // Slice 5 — weekly parent summaries. `.read` is "see what was sent to
  // parents"; `.manage` is "decide whether unattended AI output reaches
  // parents at all, and re-run a week". The second is an operator decision
  // (D16), not a teaching one, which is why it is not folded into `.read`
  // and why the teacher grant below gets only the first.
  "parent-summary.read",
  "parent-summary.manage",
  // Slice 8 — admin insights. Owner/admin only, and deliberately NOT in the
  // teacher grant below: these reports rank classes and subjects against each
  // other across the whole school, which is management information about
  // colleagues' work rather than teaching workflow.
  "insight.read",
] as const;

// The `teacher` role's exact Phase 5 grant. Explicit inclusion list, mirroring
// PHASE_2_TEACHER_PERMISSIONS / PHASE_3_BURSAR_PERMISSIONS: an inclusion list
// fails loudly if a future Phase 5 permission is added without a teacher
// decision, whereas an exclusion filter would silently grant it.
export const PHASE_5_TEACHER_PERMISSIONS = [
  "lesson-plan.read",
  "lesson-plan.create",
  "lesson-plan.update",
  "lesson-plan.delete",
  // Both slice-3 permissions are teacher-facing: the subject teacher is the
  // person who knows whether a drafted comment is true of the student in front
  // of them, and CLAUDE.md's AI hard rule requires a human approval gate on
  // report-card comments specifically. Granting `.generate` without `.write`
  // would leave a teacher able to spend budget on drafts they cannot then use.
  "report-card-comment.generate",
  "report-card-comment.write",
  // Read-only on parent summaries, deliberately without `.manage`. A form
  // teacher fielding "the school said my child was late twice last week"
  // needs to read the note the parent is holding; deciding whether the
  // school sends unattended AI notes to parents at all is not theirs to
  // flip.
  "parent-summary.read",
] as const;

// Phase 3 / Slice 15 — the `bursar` role's exact grant. Explicit inclusion
// list (mirrors PHASE_2_TEACHER_PERMISSIONS), not "admin minus a few" — finance
// is a strict subset of admin's permissions, and an inclusion list fails
// loudly if a future Phase 3 permission is added here without a bursar
// decision, whereas an exclusion filter would silently grant it.
//
// Deliberately excluded: auth.2fa.* (auth surface, not finance),
// staff-bvn.* (HR-adjacent staff-payroll surface), payment.refund AND
// payroll.transfer (both highest-trust money-movement mutations — owner+admin
// only), and every Phase 0/1/2 permission (academics, roster, staff, school
// settings). payroll.read/payroll.process ARE included — running payroll
// (create/update/approve/payslip) is routine bursar work; only the actual
// bank transfer is excluded.
//
// Gap closed 2026-08-02: academic-year.read, term.read, and class-arm.read
// added. These are read-only scoping context, not "academics access" — every
// finance screen (dashboard, invoice generation, invoice list, debtors) needs
// a year/term/class-arm to scope its query against, the same way `teacher`
// already holds class-arm.read/class-level.read/etc. despite having no
// academic edit rights (see PHASE_2_TEACHER_PERMISSIONS below). Without these,
// bursar could reach the finance shell (fixed same day — see (admin)/layout.tsx)
// but every finance page's year/term/class-arm selector 403'd, making the role
// non-functional end-to-end despite holding every finance.* permission it
// needed. Missed at Slice 15 because bursar-scope.spec.ts's negative walk
// never exercised these three endpoints.
export const PHASE_3_BURSAR_PERMISSIONS = [
  "fee-category.read",
  "fee-category.create",
  "fee-category.update",
  "fee-category.delete",
  "fee-item.read",
  "fee-item.create",
  "fee-item.update",
  "fee-item.delete",

  "discount-rule.read",
  "discount-rule.create",
  "discount-rule.update",
  "discount-rule.deactivate",

  "invoice.read",
  "invoice.issue",
  "invoice.cancel",
  "invoice.adjust",
  "invoice.adjust.approve",

  "payment.read",
  "payment.record",

  // Student credit manual grant / adjust / refund-out / reversal /
  // wrong-account / auto-apply config (Voclain, 2026-12-23): the bursar
  // has almost the same finance privileges as the owner by default, so
  // this is granted here — an owner/admin can turn it off for the bursar
  // role or one bursar in Settings → Finance visibility (the
  // `student_credit` option; see finance-visibility.dto.ts). Routine
  // grant-from-unapplied and apply ride payment.record above.
  "student-credit.adjust",

  "payment-plan.create",
  "payment-plan.read",
  "payment-plan.delete",

  "finance.debtors.read",
  "finance.debtors.remind",

  "expense-category.read",
  "expense-category.create",
  "expense-category.update",
  "expense-category.delete",
  "expense.read",
  "expense.create",
  "expense.update",
  "expense.delete",

  "finance.dashboard.read",

  "payroll.read",
  "payroll.process",

  "academic-year.read",
  "term.read",
  "class-arm.read",
] as const;

// The Phase 2 subset granted to the `teacher` role at the GUARD level. The
// SERVICE layer (getTeacherScope) then narrows these to the teacher's own
// arms/subjects — two-layer gate: the guard authorizes the role, the service
// scopes the row. form-review + comment are INCLUDED because a form teacher
// needs them; withholding them at the guard to "enforce scope" would 403
// legitimate form teachers (the service checks ClassArm.classTeacherId).
// subject-attendance.* is granted unconditionally here; the service's opt-in
// (assertEnabled) 404s when the school hasn't turned the feature on.
//
// `grading-scheme.read` — added 2026-07-28. Missing since this const was
// authored at the Phase 2 slice 9 RBAC rollup (PR #55, 2026-06-10): every
// teacher's gradebook grid (GradebookGridPage) unconditionally calls
// GET /grading-scheme to read the components/weights it renders, but that
// endpoint requires `grading-scheme.read`, which no teacher role held — a
// 403 the moment any real teacher opened a subject's gradebook. Found during
// the Phase 4 design-system restyle's mandatory live-verification pass; see
// docs/deferred.md and [[project_phase4_restyle]]. Read-only: teachers must
// NOT get `grading-scheme.update` (scheme/weight configuration stays
// owner/admin). Audited the rest of this list against every teacher-facing
// frontend call site at the same time (apps/web/src/app/(teacher)/** and
// components/teacher/**) — no other permission gap found; every other API
// call teacher pages make is already covered by this const or the Phase 1
// teacher grant in packages/db/src/seeds/system-roles.ts.
export const PHASE_2_TEACHER_PERMISSIONS = [
  "assessment.read",
  "assessment-score.read",
  "assessment-score.create",
  "assessment-score.update",
  "assessment.sign-off",
  "assessment.aggregate",
  "attendance.read",
  "attendance.mark",
  "subject-attendance.read",
  "subject-attendance.mark",
  "report-card.read",
  "report-card.form-review",
  "report-card.comment",
  "grading-scheme.read",
  // Pupil photo for own form class only (service-scoped).
  "student.photo.update",
] as const;

// Smart Student Import (2026-08-20) — camera-captured student registers.
//
// Its own descriptively-named constant rather than an entry in
// PHASE_5_PERMISSIONS, per CLAUDE.md's convention for work that isn't a
// numbered Phase: Phase 5 is closed (slices 1-5 + 8, all shipped) and
// Phase 7 is explicitly held pending an embeddings vendor decision, so
// force-fitting this into either would misdate it.
//
// ONE new permission, not two. The split mirrors the reasoning
// `report-card-comment.generate` / `.write` already encodes — one action
// spends the school's AI budget, the other writes a permanent student
// record — but here the second half already exists: committing a scan IS a
// student import, running through the same worker, the same validation and
// the same audit action as a CSV commit. Minting a `student.scan.commit`
// alongside `student.import` would create two permissions a school could
// set inconsistently for one indivisible outcome.
//
// So: `student.scan` gates the extraction (the spend), and the existing
// `student.import` gates the commit (the write). A school that already
// decided who may bulk-create students has already answered the second
// question.
//
// Owner and admin only — deliberately NOT teacher-facing. Bulk student
// intake is an office task, and `student.import` is already admin/owner
// (see PHASE_1 grants); granting `student.scan` more widely than the
// permission that commits its output would let a teacher spend the school's
// AI budget producing rows they cannot then import.
export const SMART_IMPORT_PERMISSIONS = [
  "student.scan",
] as const;

// Phase 7 — Curriculum RAG. Uploading a scheme of work is a TEACHING act, not
// an office one: the person who knows whether a document is the current
// syllabus is the teacher who works from it, and a curriculum library only an
// admin could fill would sit empty. So `curriculum.read` and
// `curriculum.upload` both go to teachers (see PHASE_7_TEACHER_PERMISSIONS).
//
// `curriculum.delete` is ALSO teacher-facing, but OWNERSHIP-SCOPED at the
// service layer (revised 2026-09-03 — it was withheld entirely at first). The
// permission is the coarse gate; CurriculumService.remove is the substantive
// one, and it lets a teacher delete only a document they uploaded themselves.
//
// There is no `curriculum.retrieve` permission. Retrieval is not a user
// action; it is something lesson-plan generation does on the teacher's behalf,
// and it is already gated by `lesson-plan.create`. A separate permission would
// suggest a surface that does not exist.
export const PHASE_7_PERMISSIONS = [
  "curriculum.read",
  "curriculum.upload",
  "curriculum.delete",
] as const;

// The teacher-facing subset, granted in the seed alongside PHASE_5_TEACHER_PERMISSIONS.
//
// `curriculum.delete` IS included (revised 2026-09-03) — but it is
// OWNERSHIP-SCOPED at the service layer: a teacher may delete only a document
// they uploaded themselves, while owner and admin may delete any. See
// CurriculumService.remove.
//
// The original grant withheld it entirely, on the reasoning that deleting
// cascades chunks and changes what other teachers' plans are grounded in. Two
// things were wrong with that. The reasoning was thinner than it looked — a
// document is scoped to one (subject, classLevel), so the people affected are
// that subject's own teachers — and the practical effect was that NOBODY could
// delete through the UI, because the only role that can load the curriculum
// page is the one the permission was withheld from.
//
// What the protection actually needs to guard is a teacher deleting a
// COLLEAGUE'S material. `uploadedBy` guards exactly that.
export const PHASE_7_TEACHER_PERMISSIONS = [
  "curriculum.read",
  "curriculum.upload",
  "curriculum.delete",
] as const;

// Phase 8 / CP1 — Event Calendar (docs/modules/phase-8.md §15 D28). Named for
// the feature rather than force-fit into a phase array, per CLAUDE.md's
// permission-naming rule for work that isn't a numbered phase's own set.
//
// `national-event.hide` is separate from calendar-event.update on purpose:
// hiding a national holiday changes what the WHOLE school sees without touching
// any row the school owns, and it should read as its own decision in a role
// grant and in the audit log.
export const CALENDAR_PERMISSIONS = [
  "calendar-event.read",
  "calendar-event.create",
  "calendar-event.update",
  "calendar-event.delete",
  "national-event.hide",
] as const;

// The read subset every staff role holds. D4: the calendar is visible to all
// users — including bursar, whose grants are otherwise finance-only. That is a
// deliberate, recorded widening (D28), not scope creep into
// PHASE_3_BURSAR_PERMISSIONS' reasoned exclusions: the calendar carries no
// academic, roster or financial data.
export const CALENDAR_READ_PERMISSIONS = ["calendar-event.read"] as const;

// Announcements (docs/modules/announcements.md A1). Sending is owner/admin —
// a teacher messaging the whole school is a different feature (a class
// message) and is not in v1. Reading is every staff role, like the calendar:
// an announcement to "everyone" that staff cannot see would be absurd.
export const ANNOUNCEMENT_MANAGE_PERMISSIONS = ["announcement.read", "announcement.create"] as const;
export const ANNOUNCEMENT_READ_PERMISSIONS = ["announcement.read"] as const;

// Homework (docs/modules/the-school-day.md Part B). Two permissions, and the
// split is who may SET work versus who may merely see it.
//
// `homework.create` goes to TEACHER as well as owner/admin — unlike
// announcements, where a teacher addressing the whole school is the school
// speaking in their voice. Setting homework IS teaching work. The service
// still holds a teacher to the classes and subjects their own teacher scope
// lists (B8), exactly as the gradebook does; the permission opens the feature,
// the scope decides the class.
//
// bursar gets read only, on the same reasoning as the calendar: it carries no
// financial data, and a bursar fielding "what homework does my child have?"
// at the counter should be able to answer.
export const HOMEWORK_MANAGE_PERMISSIONS = ["homework.read", "homework.create"] as const;
export const HOMEWORK_READ_PERMISSIONS = ["homework.read"] as const;

// Behaviour records (docs/modules/the-school-day.md Part C). Owner, admin and
// TEACHER — a conduct note is the judgement of whoever was in the room.
//
// BURSAR gets neither, unlike homework and the calendar, and the difference is
// the point: those carry no academic or personal judgement and a bursar has an
// everyday reason to see them. This is the most sensitive thing a school writes
// about a child, and "no reason to read it" is the whole test.
//
// There is no parent-facing permission at all, because there is no
// parent-facing endpoint (C14).
export const BEHAVIOUR_PERMISSIONS_LIST = ["behaviour.read", "behaviour.create"] as const;

// Phase 9 / CP2.1 — the school's behaviour settings and points categories
// (docs/modules/phase-9.md §9 CP2-D5). Owner (wildcard) and admin only.
// CP2.3 adds `behaviour.decide`: approving or rejecting a proposed discipline
// action. A teacher proposes with `behaviour.create` and never decides.
export const BEHAVIOUR_ADMIN_PERMISSIONS = ["behaviour.manage", "behaviour.decide"] as const;

// Phase 9 / CP3 + #630 — health records and the sickbay. Owner (wildcard),
// admin and the Health officer ONLY (Voclain, #630): not class teachers,
// deputies, counsellor or principal unless they also hold one of those
// roles, and not the parent portal. `health.write` is the write permission
// the API requires; `health.manage` is kept granted alongside it for
// compatibility. There is no teacher-note permission any more.
export const HEALTH_PERMISSIONS = ["health.read", "health.write", "health.manage", "sickbay.manage"] as const;
/** @deprecated #630 removed teacher access; kept empty so imports fail loudly at review, not silently. */
export const HEALTH_NOTE_PERMISSIONS = [] as const;

// Phase 9 / CP4 — assignments: submitted work and marking
// (docs/modules/phase-9.md §11 CP4-D2). Owner (wildcard), admin and TEACHER;
// the service holds a teacher to their own class and subject pairs, as homework
// and the gradebook do. The BURSAR holds neither, although they read the
// homework list: a child's work is not a counter matter.
export const ASSIGNMENT_PERMISSIONS = ["assignment.read", "assignment.mark"] as const;

// Phase 9 / CP5.1 — student charges (F2, docs/modules/phase-9.md §13 CP5-D6).
// Owner, admin and bursar: list a student's charges, add one by hand, void an
// open one. Billing waiting charges onto a supplementary invoice uses the
// existing invoice.issue. Teachers hold none.
export const STUDENT_CHARGE_PERMISSIONS = ["charge.read", "charge.raise", "charge.void"] as const;

// Phase 9 / CP5.2 — transport (docs/modules/phase-9.md §13 CP5-D11). Owner and
// admin manage vehicles, drivers, routes, stops and places; the bursar reads.
// Setting a route's FEE needs charge.raise instead, so the bursar can set it.
export const TRANSPORT_READ_PERMISSIONS = ["transport.read"] as const;
export const TRANSPORT_PERMISSIONS = ["transport.read", "transport.manage"] as const;

// Phase 9 / CP6 — the library (docs/modules/phase-9.md §14 CP6-D8). `read`
// sees the catalogue and loans; `manage` keeps books and copies; `lend` issues,
// returns and renews. The librarian holds those three. `settings` (the loan
// period, limits and, from CP6.2, the fine rules) is owner and admin only: a
// fine is money a family owes, and the librarian lends rather than sets policy.
export const LIBRARY_PERMISSIONS = ["library.read", "library.manage", "library.lend"] as const;
export const LIBRARY_SETTINGS_PERMISSIONS = ["library.settings"] as const;
// Phase 9 / CP6.3 — digital resources (§14 CP6-D7). Owner (wildcard), admin,
// the Librarian and TEACHER hold both. Like the question bank, the guard
// authorises the role and the service scopes the row: a teacher adds only for
// the subjects they teach at those levels, and removes only their own.
export const LIBRARY_RESOURCE_PERMISSIONS = ["library.resource.read", "library.resource.write"] as const;

// Phase 9 / CP6b — hostels and boarding (docs/modules/phase-9.md §15 CP6b-D9,
// §15.8). `read` sees hostels, rooms and boarders (owner, admin, bursar);
// `manage` keeps hostels, rooms, house masters and beds (owner, admin);
// `house` is a house master's work on the hostels they are assigned to
// (teacher, the optional House master role, admin), scoped by the service. A
// hostel's FEE needs charge.raise instead, as a route's fee does.
export const HOSTEL_READ_PERMISSIONS = ["hostel.read"] as const;
export const HOSTEL_PERMISSIONS = ["hostel.read", "hostel.manage"] as const;
export const HOSTEL_HOUSE_PERMISSIONS = ["hostel.house"] as const;
// Phase 9 / CP7 — online admission applications (docs/modules/phase-9.md §16):
// owner, admin and the optional Admissions officer role (§16.8 answer 1).
// Sprint 3 (Voclain, 2026-12-18): admission.review is the leadership review
// step — start review, book/change the assessment, record the result —
// held by Principal/Head/Vice/Assistant as well as owner/admin/officer.
// It never opens applicant documents and never offers, rejects, withdraws,
// records acceptance or admits: those stay admission.manage /
// admission.admit (owner/admin/officer, then owner/admin).
export const ADMISSION_PERMISSIONS = ["admission.read", "admission.review", "admission.manage"] as const;
// The form, the switch and the officers: owner and admin only, never an officer.
export const ADMISSION_SETTINGS_PERMISSIONS = ["admission.settings"] as const;
// CP7.2 — Admit creates the student, so it is the admin's (owner, admin): an
// officer takes an application as far as an accepted offer (§16.8). The same
// permission reads a student's admission documents from the student page.
export const ADMISSION_ADMIT_PERMISSIONS = ["admission.admit"] as const;

// Sprint 3 invariant: admission.manage IMPLIES admission.review. Review is
// the earlier, narrower step (start review, assessment, result); a role
// trusted to offer/reject/withdraw/record acceptance must never be locked
// out of the step before it. System bundles already satisfy this (admin,
// admission_officer); the risk is a CUSTOM role (school-scoped, is_system =
// false) granted manage without review. There is no role-permission CRUD in
// the API yet, so the invariant is enforced where custom roles can actually
// be written: migration 20270313120000_custom_role_admission_review backfills existing custom roles with
// an audit row per role, and its trigger maintains it on any future
// insert/update of roles.permissions. Any future role create/edit endpoint
// MUST also normalise through this helper (and audit the auto-grant) so the
// API response shows the effective permissions, not just the stored ones.
export function withImpliedAdmissionReview(
  permissions: readonly string[],
): string[] {
  const held = [...new Set(permissions)];
  if (held.includes("admission.manage") && !held.includes("admission.review")) {
    held.push("admission.review");
  }
  return held;
}

// Phase 9 / CP8 — private messaging (docs/modules/phase-9.md §17, §17.8).
// read/reply: every role a parent can write to (teacher, bursar, the appointed
// principal, head teacher and Inbox officer, admin); the service narrows each
// to the conversations addressed or passed to them. start: the school office
// (admin, Inbox officer). settings: appointing them (admin).
export const MESSAGE_PERMISSIONS = ["messages.read", "messages.reply"] as const;
export const MESSAGE_START_PERMISSIONS = ["messages.start"] as const;
export const MESSAGE_SETTINGS_PERMISSIONS = ["messages.settings"] as const;
// CP8.2 — clearing a flagged conversation (owner, admin): the flag opened it
// to them, and only they decide it is resolved.
export const MESSAGE_OVERSEE_PERMISSIONS = ["messages.oversee"] as const;

// Phase 8 / CP2 — Recording Completeness (docs/modules/phase-8.md §16 D39).
// Owner/admin only. Named `reports.*`, deliberately not `report-card.*`.
//
// `reports.teacher-activity.read` is separate so a future grant of the
// school-wide completeness report to a wider role cannot silently carry the
// per-teacher view with it (§4.4, §3.4 D22). Every read of it is audited (D23).
//
// Phase 9 / CP1 adds `reports.export` (docs/modules/phase-9.md §8 CP1-D7): an
// Excel or PDF copy of a report takes its rows out of the system, so it is a
// permission of its own, owner/admin only, and every export is audited. It
// never stands alone — the export also checks the report's own read
// permission, so exporting cannot reach a report the person cannot open.
export const REPORTS_PERMISSIONS = [
  "reports.completeness.read",
  "reports.teacher-activity.read",
  "reports.export",
  // Phase 9 / CP1.2: the Academic, Attendance and Enrolment tabs (§8.3).
  // Owner/admin only; they name students, so they are not part of the
  // completeness permission a wider role might one day be given.
  "reports.analytics.read",
] as const;

// Phase 9 / CP1.3 — Excel and PDF copies of a list the person is already
// looking at (docs/modules/phase-9.md §8.9 CP1-D10). The server lays out rows
// the page sends; it reads nothing, so this grants no data — only the use of
// the formatter. Every staff role holds it (owner by wildcard); every export
// is audited.
export const TABLE_EXPORT_PERMISSIONS = ["export.table"] as const;

// Phase 8 / CP3 — Timetable builder (docs/modules/phase-8.md §17 D35).
// CP3 grants both to owner/admin only. Teacher, student and guardian read
// surfaces arrive in CP4, whose plan-first decides their endpoints and grants.
export const TIMETABLE_PERMISSIONS = ["timetable.read", "timetable.manage"] as const;

// Phase 8 / CP4 — a teacher's own timetable (§18 D37/D38): their lessons across
// classes, plus the read-only grid of classes they form-teach. Teacher only;
// owner/admin use the builder (timetable.read). Kept separate from
// TIMETABLE_PERMISSIONS so granting it can never carry the whole-school grid.
export const TIMETABLE_OWN_READ_PERMISSIONS = ["timetable.own.read"] as const;

// Promotion engine (2026-09-17) — cross-cutting initiative, not a numbered
// Phase, so it gets its own descriptively-named constant per CLAUDE.md's
// "Permission naming for work that isn't a numbered Phase".
//
// Two permissions, not one, and the split is the point: `promotion.read`
// renders the whole-school preview (who would move where), while
// `promotion.commit` is the single approval that writes an enrollment for
// every student in the school at once. That is the largest single write any
// school-scoped role can make, and the 2026-08-25 carry-over incident is what
// it looks like when it goes wrong — so being able to LOOK at the plan is
// deliberately cheaper than being able to APPLY it.
//
// teacher and bursar get neither. Owner holds "*"; admin gets both via the
// ALL_PERMISSIONS-minus-owner-only assembly in
// packages/db/src/seeds/system-roles.ts.
export const PROMOTION_PERMISSIONS = [
  "promotion.read",
  "promotion.commit",
] as const;

// Phase 8c / CP6b — Result Checker PINs (docs/modules/phase-8.md §21.3).
// Owner/admin only. `manage` generates and voids batches; generating returns
// the only copy of the plaintext PINs that will ever exist (D16), so it is not
// a teacher or bursar act.
export const RESULT_PIN_PERMISSIONS = ["result-pin.read", "result-pin.manage"] as const;

// Phase 8c / CP5b — the question bank (docs/modules/phase-8.md §22.2).
// Four permissions because the four acts have different stakes: `read` sees
// exam content before it is sat; `write` drafts, edits and discards; `approve`
// is the human gate every question passes before a paper can use it (D62, and
// the AI hard rule for AI drafts); `generate` spends the school's AI budget.
//
// admin and teacher hold all four. A teacher is held by QuestionBankService to
// the (class level, subject) pairs they teach — D62's "the subject teacher
// approves" — so the guard authorises the role and the service scopes the row,
// the gradebook's two-layer gate. Bursar holds none.
export const QUESTION_BANK_PERMISSIONS = [
  "question.read",
  "question.write",
  "question.approve",
  "question.generate",
] as const;

// Phase 8c / CP5c — exam papers (docs/modules/phase-8.md §22.3). `read` also
// covers EXPORTING a final paper (each export is audited); `finalise` freezes a
// paper for printing and is held apart from `write` because it is the moment
// the paper stops being a draft. admin and teacher hold all three; the service
// holds a teacher to the subjects they teach at each level, as for the bank.
export const EXAM_PAPER_PERMISSIONS = [
  "exam-paper.read",
  "exam-paper.write",
  "exam-paper.finalise",
] as const;

// Online exams (CBT, docs/modules/cbt.md). `read` sees sittings and results;
// `manage` schedules, publishes and closes a sitting, reveals its invigilator
// codes (audited) and sends scores to the gradebook. admin and teacher hold
// both; the service holds a teacher to the subjects they teach at each level,
// as for exam papers (D62). Bursar holds none.
export const CBT_PERMISSIONS = ["cbt.read", "cbt.manage"] as const;

// ID cards (2026-10-19, docs/modules/id-cards-and-store.md §3). `read` sees
// who holds a card and prints; `issue` issues, cancels and reissues. Owner and
// admin only.
export const ID_CARD_PERMISSIONS = ["id-card.read", "id-card.issue"] as const;

// The Store and fixed assets (2026-10-19, docs/modules/id-cards-and-store.md
// §4). Owner's answer 5: the Storekeeper runs the store day to day
// (store.read, store.manage, asset.read, asset.manage); the bursar sees stock
// and its value, sells to students (billing) and approves stock-take
// adjustments (store.read, store.sell, store.approve, asset.read); owner and
// admin hold everything.
export const STORE_PERMISSIONS = ["store.read", "store.manage", "store.sell", "store.approve"] as const;
export const ASSET_PERMISSIONS = ["asset.read", "asset.manage"] as const;

// The school's public website (2026-10-22, docs/modules/school-website.md).
// Edits the page, posts news and photos, and puts events and announcements on
// it. Owner and admin.
export const WEBSITE_MANAGE_PERMISSIONS = ["website.manage"] as const;

// Pupil photos (Voclain, 2027-01-02): front desk (secretary) and a form
// teacher (service-scoped to their own arm) may add a pupil photo directly,
// without the broad student.update. Parents/students submit to pending and
// the school approves (admin/owner + secretary) before it goes live.
export const STUDENT_PHOTO_PERMISSIONS = ["student.photo.update", "student.photo.approve"] as const;

export const PRESENCE_PERMISSIONS = ["presence.read", "presence.review", "presence.export"] as const;

// Student credit (docs/modules/student-credit.md): manual grant / adjust /
// refund-out / wrong-account / reversal / auto-apply config. Owner, admin
// and bursar by default (Voclain, 2026-12-23 — in
// PHASE_3_BURSAR_PERMISSIONS); an owner/admin can switch it off for the
// bursar role or one person in Settings → Finance visibility, and the
// controller re-checks that grant on every adjust handler. Other roles
// hold it only where an admin enables finance for them there (FULL or the
// `student_credit` option). Routine grant-from-unapplied and apply ride
// payment.record.
export const STUDENT_CREDIT_PERMISSIONS = ["student-credit.adjust"] as const;

export const ALL_PERMISSIONS = [
  "messaging-wallet.top-up",
  "messaging-whatsapp.manage",
  "messaging-paid.manage",
  ...PHASE_0_PERMISSIONS,
  ...PHASE_1_PERMISSIONS,
  ...PHASE_2_PERMISSIONS,
  ...PHASE_3_PERMISSIONS,
  ...PHASE_4_PERMISSIONS,
  ...ADMIN_DASHBOARD_PERMISSIONS,
  ...PHASE_5_PERMISSIONS,
  ...PAYSTACK_SETUP_PERMISSIONS,
  ...SMART_IMPORT_PERMISSIONS,
  ...PHASE_7_PERMISSIONS,
  ...CALENDAR_PERMISSIONS,
  ...ANNOUNCEMENT_MANAGE_PERMISSIONS,
  ...HOMEWORK_MANAGE_PERMISSIONS,
  ...BEHAVIOUR_PERMISSIONS_LIST,
  ...BEHAVIOUR_ADMIN_PERMISSIONS,
  ...HEALTH_PERMISSIONS,
  ...ASSIGNMENT_PERMISSIONS,
  ...STUDENT_CHARGE_PERMISSIONS,
  ...TRANSPORT_PERMISSIONS,
  ...LIBRARY_PERMISSIONS,
  ...LIBRARY_SETTINGS_PERMISSIONS,
  ...LIBRARY_RESOURCE_PERMISSIONS,
  ...HOSTEL_PERMISSIONS,
  ...HOSTEL_HOUSE_PERMISSIONS,
  ...ADMISSION_PERMISSIONS,
  ...ADMISSION_SETTINGS_PERMISSIONS,
  ...ADMISSION_ADMIT_PERMISSIONS,
  ...MESSAGE_PERMISSIONS,
  ...MESSAGE_START_PERMISSIONS,
  ...MESSAGE_SETTINGS_PERMISSIONS,
  ...MESSAGE_OVERSEE_PERMISSIONS,
  ...REPORTS_PERMISSIONS,
  ...TABLE_EXPORT_PERMISSIONS,
  ...TIMETABLE_PERMISSIONS,
  ...TIMETABLE_OWN_READ_PERMISSIONS,
  ...PROMOTION_PERMISSIONS,
  ...RESULT_PIN_PERMISSIONS,
  ...QUESTION_BANK_PERMISSIONS,
  ...EXAM_PAPER_PERMISSIONS,
  ...CBT_PERMISSIONS,
  ...ID_CARD_PERMISSIONS,
  ...PRESENCE_PERMISSIONS,
  ...STORE_PERMISSIONS,
  ...ASSET_PERMISSIONS,
  ...WEBSITE_MANAGE_PERMISSIONS,
  ...FINANCE_VISIBILITY_PERMISSIONS,
  ...STAFF_ATTENDANCE_PERMISSIONS,
  ...HR_LEAVE_PERMISSIONS,
  ...STUDENT_CREDIT_PERMISSIONS,
  ...STUDENT_PHOTO_PERMISSIONS,
  /* extend per phase */
] as const;

export type Permission = (typeof ALL_PERMISSIONS)[number] | "*";

export const PERMISSION_WILDCARD: Permission = "*";
