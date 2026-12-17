# Sprint 3 — roles & navigation usability (#626)

Date: 18 Dec 2026. Branch `fix/sprint3-roles-nav-usability`, base main
`8835d20c` (post-#635). Draft only; no merge/deploy without maintainer
approval. Auth-adjacent: maintainer review required.

## Claims / overlap
- Claimed: users/invitations services + DTOs, invitation appointment
  migration `20270307120000_invitation_appointment_roles`, staff invite /
  staff list / settings-users UI, admin nav labels + topbar context,
  onboarding guide + regenerated help index.
- Overlap: `nav-items.ts` also touched by draft #621 (Smart Attendance
  entry) — label/keyword edits only here, reconcile at merge. Schema also
  touched by #619 (smart-attendance migrations 20270304–06); this migration
  is 20270307, additive, one column. No dashboard (#623/#636), attendance
  (#619/#621), rate-limit/pool/reminder (Sprint A) files touched.
- Stage A frozen respected: no standalone Principal/Head Teacher role, no
  Stage B/C, no admin email changes. Appointment always alongside a main role.

## What changed
- Invite with appointment: `appointmentRoleKeys` (principal/head_teacher)
  on the invitation, granted in the accept transaction with the main role;
  resend carries it; pending lists and the invitation email name it
  ("a teacher and Head Teacher").
- One role vocabulary (`lib/staff/role-labels.ts`) for filter, invite and
  Staff access: filter list = assignable list, same names.
- Settings → Users renamed **Staff access**: everyone who can sign in
  including the owner (`isSelf`), pending invitations with job shown, and a
  plain-language "Who can do what" matrix.
- Class vs subject teacher explained at invite and on the staff list
  ("Class teacher: Primary 1A" / "Subject teacher (no class of their own)").
- Nav plain labels: "Students in classes", "Features your school uses";
  search synonyms bill/register/result. Later-phase items stay hidden
  (`LATER_PHASE_ITEMS` is empty — decision flagged for Voclain: hide, not
  "coming soon"). Module-filtered menus unchanged; topbar account menu now
  shows school + role(s) (term selector already in topbar; no plan field
  exists on the auth school DTO, so no plan is invented).
- Guide updated; help index regenerated.

## Migration
Additive `invitations.appointment_role_keys TEXT[] NOT NULL DEFAULT '{}'`.
Existing invitations behave exactly as before. Rollback: code rollback is
safe (column ignored); column can stay.

## Tests
New: role-labels spec; users spec (list includes owner/isSelf, invalid
appointment rejected); invitations spec (teacher+Head Teacher accept grants
both). Local env has no pnpm — CI is the verification. Screenshots not
captured (no running app).

## Expansion — Vice Principal + role-duty access (Voclain, 18 Dec 2026)
Direction: add Vice Principal; staff duties differ, access only what each
role needs but never incomplete for their duties (worst case is missing
needed access); the principal's dashboard must not be a teacher dashboard.

Inventory finding: Principal/Head Teacher appointments carried ONLY parent
messages (`messages.read/reply`). Teacher + Principal landed on
/teacher/dashboard, had no dashboard.read, and could not approve report
cards (permission named report-card.principal-approve was owner/admin only,
double-gated in the workflow service). The only working oversight role was
admin — grossly over-privileged (payroll transfer, refunds, staff access,
settings, promotion commit).

Change: `SCHOOL_OVERSIGHT_PERMISSIONS` (packages/types/src/permissions.ts)
granted to principal/head_teacher/vice_principal in seed + migration
20270309120000_vice_principal_oversight_roles (inserts vice_principal,
updates existing principal/head rows; existing schools covered, not just
fresh seeds). Read/approve only: dashboard aggregates incl. fees summary,
students/guardians/enrolment/classes/subjects/terms read, attendance read
whole-school (marking stays form-teacher/owner/admin), timetable read,
report-card read + principal-approve + release, completeness/analytics/
insight read, behaviour read/decide, announcements, calendar, admissions
read, staff list read, parent messages read/reply/start/oversee.
Deliberately NOT: payroll, payment recording, user/role writes, school
settings, health records, teacher-activity/export reports, timetable/term
writes, report-card reopen (owner-only stays).

Server gates widened where permission alone would 403: students list/detail,
attendance register/summary read, report-card approve/release/principal-note/
promotion-status. Home route: oversight appointments land /dashboard before
bursar/teacher checks; teacher-only still /teacher/dashboard, bursar finance,
specialists own area. Teacher shell gains "School overview" link for
oversight holders. Dashboard page: oversight brief wording, owner/admin
housekeeping alerts (deletion/data-protection/low-stock) hidden for
oversight-only viewers; fees summary retained as oversight.
Overlap: dashboard page also in #623/#636 (heading/alert filter only here,
no aggregate internals — Sprint A owns those); attendance service in
#619/#621 (read-gate widening only, no Smart Attendance logic).

Role-duty matrix (duty -> access): owner everything; admin runs school;
principal/head/vice oversight+approvals above; teacher own classes/subjects
scoped in service; bursar finance+payroll run (no transfer/refund);
health/librarian/storekeeper/house-master own area only; admission officer
applications to accepted offer (admit stays admin); inbox officer parent
messages. No front-desk/accountant base role exists: front desk = inbox +
admission appointments on a main role; accountant = bursar. Follow-ups:
admissions/inbox appointment at invite, plan/headroom in shell, native
mobile approvals tab gate for oversight, health counts on dashboard.

## Deferred
Admissions/inbox appointment at invite, plan/headroom in shell (no plan
data on auth DTO), teacher-shell nav regrouping.

## Role expansion 2 (Voclain, 18 Dec 2026)
Assistant Head Teacher (oversight appointment), HOD / Level Coordinator,
Exam Officer, Guidance Counsellor (appointments) and Secretary / Admin
Officer (base role) added; Head Teacher labelled
"Head Teacher (Headmistress/Headmaster)". Migration
20270310120000_school_staff_roles (past Sprint A 20270308 / oversight
20270309). Limitations documented, not faked: no department/level
assignment model yet, so HOD subject/level scoping is read/review only;
announcements have no draft state, so Secretary cannot create/send them;
calendar create/update remains owner/admin-gated, Secretary reads calendar.
Counsellor has no health records; Exam Officer has no result PINs or
question generation (AI spend).
