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

## Independent review disposition (18 Dec 2026, head `7bb91268`)

Review verdict was DO NOT MERGE. This section dispositions every blocker,
major, minor and test gap. Slice D (guide, help index, role labels/matrix,
this journal) is done below; code items are **not** claimed done here —
they remain merge blockers until the code slices land in this tree and CI
proves them. Where earlier sections above conflict with this section
(filter list, one oversight bundle for all four leadership duties, HOD
scope wording), this section supersedes them.

### Adjudicated access decisions (guide/matrix now state these)
- **Deputies carry the leadership functions (CONFIRMED scope, Voclain
  18 Dec 2026 — supersedes the earlier read-only adjudication in this
  journal and in slices A–D).** Vice Principal / Assistant Head Teacher:
  whole-school dashboard incl. fees summary, attendance oversight incl.
  marking/correcting any register (exceptions), report-card
  approve/release (incl. promotion status, principal's note and free/PIN
  access choice at release, disclosed), behaviour decide, in-app
  announcements (urgent included, withdraw-own only), admissions review
  (new `admission.review`: start review, book/change assessment, record
  result), parent-message read/reply/start. NO mass email, website
  announcements or withdraw-others, NO Insights/AI spend, NO applicant
  documents, NO offer/reject/admit, NO flagged-message oversight
  (`messages.oversee` removed from the deputy bundle), and no
  fees/settings/roles/payroll. Principal / Head Teacher carry the same
  plus Insights (AI spend disclosed), mass email/website and flagged
  oversight. Applicant documents are owner/admin/admissions-officer only
  — no oversight duty opens them. Deputy bundle is exactly
  SCHOOL_OVERSIGHT minus `insight.read` and `messages.oversee`, asserted
  in staff-authority.spec; seed and migrations 20270309/20270310 carry
  identical arrays/descriptions, and 20270310 also grants
  `admission.review` to existing admin/admissions-officer rows.
- **Behaviour:** withdraw own record only for everyone except owner/admin;
  decide = owner/admin/Principal/Head Teacher/Vice Principal/Assistant
  Head Teacher/Guidance Counsellor;
  counsellor may record/propose without a teaching assignment.
- **Secretary is a base role**, front office, explicitly not Admin; guide
  no longer steers secretaries to Admin. Whole-school student/guardian/
  enrolment read, admissions-list + staff-list read, office inbox
  read/reply/start, calendar/announcements read-only,
  table export of visible lists. No documents/decide/send/invite/fees/
  settings.
- **HOD limitation disclosed:** no department/level model, so score/
  completeness/form-review reads are whole-school; no student/guardian
  lists, attendance or messages from that duty.
- **Student/guardian scope:** Exam Officer whole-school student/enrolment
  list, no guardian contacts/messages; Guidance and Secretary whole-school
  student+guardian; HOD neither list.
- **Small reads:** the earlier adjudication (oversight + HOD
  grading-scheme.read, oversight homework.read, counsellor + secretary
  attendance.read = yes) is NOT in the bundles in this tree, so
  guide/matrix no longer claim oversight homework/grading or
  counsellor/secretary attendance; HOD grading-scheme wording still
  claims it — grant it or fix the wording before merge. Oversight
  export.table = no, health.note.read = no (health officer / own-class
  teacher only); exam guardian/messages = no; HOD student/attendance/
  messages = no. Table export already in HOD/Exam/Guidance/Secretary
  bundles is disclosed in guide/matrix.
- **Head/Assistant scope:** access is whole-school in SchoolKit (not
  nursery/primary-limited); guide/matrix say so plainly. Stage-scoping
  remains a Voclain decision, not silently implied.
- **Cannot columns** are qualified "that duty alone" everywhere (guide
  intro, matrix intro/component, role-labels header): Admin+Principal
  invites/settings via Admin; Teacher+Principal health note via Teacher.
- Invite main-role list now includes Secretary; extra-duty list is the
  seven invite appointments; Admissions/Inbox officers are Settings
  appointments, with matrix rows; staff Role filter list is all 18 roles.
  Filter ≠ assignable: filter includes owner/admissions/inbox, invite
  main roles exclude them — earlier "filter list = assignable list" was
  wrong. Invite-email contradiction fixed: SchoolKit emails the invite
  and shows a one-time copy link; lost-link help says re-issue replaces it.

### Blockers
- B1 Invite form enum rejects HOD/Exam/Guidance + false helper text:
  code slice must add the three keys, fix helper text (no dashboard for
  HOD/Exam/Guidance), add schema↔options parity test. Guide already
  instructs choosing them. **Remaining blocker.**
- B2 Secretary in APPOINTMENT_ROLE_KEYS vs base design: code slice must
  remove it (keep STAFF_ROLE_KEYS) + secretary-only appointment and
  secretary→teacher role-change tests. Guide/matrix treat it as base.
  **Remaining blocker until verified in tree.**
- B3 Dead duties (Exam/HOD service gates not widened): widen each service
  gate with the scope above (whole-school Exam collation; HOD whole-school
  read/review incl. form-review + grading-scheme) or trim bundles; guide
  promises only the adjudicated scope. Per-role service tests required.
  **Remaining blocker.**
- B4 Messages start-but-never-reply: recipient groups (secretary→OFFICE,
  vice/assistant→leadership, counsellor→own), startedBy in recipients,
  passOptions/actingAs/holdersOf; secretary start→parent reply→alerted+
  replies test. Guide promises reply/start for those duties.
  **Remaining blocker.**
- B5 Stale conformance/users/help tests: help index regenerated in slice D
  from the guide (exact-regeneration method verified against the parent's
  password-paragraph index before editing; only stale sections differed).
  Two-gate exception strings + listUsers contradiction are code-slice
  items; do not merge on red conformance. **Remaining blocker (code/CI).**

### Major
- M1 Behaviour withdraw-anyone: split canReadWholeSchool from
  canWithdrawOthers (owner/admin only); decide per adjudication above;
  counsellor propose without teaching; remove dead withdraw button.
  Guide/matrix state this. **Code remaining.**
- M2 Head/Assistant whole-school + separation of duties: disclosed in
  guide/matrix (whole-school). Under the confirmed deputy scope an
  Assistant Head Teacher alone can approve+release (incl. accessMode) and
  set promotion — that was the deputising function as then understood;
  SUPERSEDED by the defaults at the end of this journal (promotion +
  principal's note are Principal/Head-only; Head whole-school by
  default, stage limit only if explicitly assigned).
- M3 Accept silently drops appointments: throw unless granted == keys,
  audit only granted. **Code remaining.**
- M4 Invite delegability/cardinality/exclusivity + triple list: shared
  INVITE_APPOINTMENT_ROLE_KEYS, service max, at most one oversight
  appointment, coversAll delegability. **Code remaining.**
- M5 Resend revalidation; revoke owner-only mirror + audit keys.
  **Code remaining.**
- M6 Migration 20270309 principal/head insert-if-missing; vice name/
  description update. **Code remaining.**
- M7 Dashboard payload leaks owner/admin items to oversight: server-side
  viewer filter; debtors alert repoint/drop for non-finance. Fees summary
  for oversight/deputies is intended and disclosed. **Code remaining.**
- M8 Exam Officer student bio over-broad: minimised roster read (guide
  promises student/enrolment list, no guardian contacts). **Code remaining.**
- M9 Admissions documents / announcements mass-email/website/withdraw /
  Insights AI spend: confirmed scope implemented in this tree (documents
  owner/admin/officer; in-app send incl. deputies, email/website
  Principal/Head/owner/admin only, withdraw-own for deputies and
  withdraw-others Principal/Head/owner/admin; Insights
  Principal/Head/owner/admin, spend disclosed; admissions review for
  leadership, offer/reject/admit unchanged). **Done in cifix; CI proof
  remaining.**
- M10 Nav/home under-access + small reads: small-read decisions above;
  teacher-shell duty entries, oversight attendance arm picker (read, not
  "Take attendance"), secretary admissions buttons must not 403.
  **Code remaining.**
- M11 Flagged messages to deputies incl. reported person: deputies no
  longer hold `messages.oversee` and never see flagged threads by virtue
  of the appointment (guide/matrix state this). Excluding a
  named/reported Principal/Head from their own flagged thread still
  needs a reported-user field. **Decision + code remaining (principal/
  head reported-person exclusion).**
- M12 Guide/matrix inaccuracies: **fixed in slice D** — HOD/Exam/Guidance/
  Secretary/Admissions/Inbox rows, invite/filter lists, secretary base not
  Admin steer, cannots qualified, HOD whole-school limitation, exam/
  guidance/secretary student/guardian scope, secretary user.read/messages,
  bursar messages narrowed to addressed/passed threads, "everyone sees
  School news" corrected (specialist main roles do not), teacher/bursar
  major cans/cannots, admin cannots (reopen, 2FA, messaging wallet),
  invite-email contradiction, empty-screen teacher qualified by extra
  duty, orphan trailing paragraph replaced with a pointer to the full list.

### Minor
Guide/matrix minors fixed in slice D: secretary calendar read-only, exam cannots incl.
approve/release/AI generation, owner cannot hard-delete student records,
salary-at-invite box effectively owner/admin, journal filter=assignable
corrected above. Code minors remaining: migration duplicate
report-card.comment (follow-up UPDATE if applied anywhere, do not edit an
applied migration), HOD seed/migration description parity, public
invitation DTO/accept page showing appointments, 20270307 IF NOT EXISTS/
CHECKs, stale comments (users.controller, seed block, invitations/schema).

### Test gaps
All eight remain merge-gate evidence, none claimed by slice D: (1) invite/
accept per role incl. secretary base, multiples/duplicates/exclusivity,
resend, email labels, form parity; (2) per-role allowed/denied service
execution appointment-only and Teacher+appointment; (3) negative/
cross-tenant probes; (4) home-route/nav per role incl. combined;
(5) migration upgrade/idempotency/seed≡migration/migrate-only≡fresh;
(6) mobile matrix/nav/dashboard — no mobile code in this PR, confirm the
app derives the same permissions/home logic; (7) matrix/guide truth test
(every seeded role present, cans/cannots vs bundles) — role-labels spec
is outside slice D scope; (8) reverse two-gate checks. Slice D local
verification: help index regenerated faithfully (45 sections; the
Who-does-what list is split into main roles + "Extra duties on top of a
main role" so the longer truthful text does not dilute search) and the
real searchGuide run locally against the regenerated index: tuned
paraphrases 44/44 top-3 and 34 top-1, holdout 19/20 top-3 and 16 top-1
(only the known miss), every searchable section first by its own title,
and the spec's ordinary questions all correct. No pnpm/CI run here.

### Remaining blockers before merge
1. Code slices land B1–B5 + M1, M3–M11 code items above, with the
   confirmed deputy bundle and small-read grants matching the
   guide/matrix exactly. (Deputy reconciliation done in cifix; the
   small-read adjudication — oversight homework/grading-scheme,
   counsellor/secretary attendance, HOD grading-scheme — is NOT in the
   bundles, so guide/matrix no longer claim the first two; HOD
   grading-scheme wording still claims it and needs either the grant or
   a wording fix.)
2. Voclain decisions: Head/Assistant stage scope (M2), flagged-message
   safeguarding incl. reported-person exclusion (M11).
3. CI green incl. two-gate conformance, users/staff-authority, help
   search/index exact regeneration, web TS; per-role service tests (gap 2).
4. Mobile confirmation (gap 6). No merge/deploy/migration without
   maintainer approval; auth-adjacent review required.


### Defaults applied (Voclain, 2026-12-18, slice 1): flagged reported person

- **Reported-person exclusion:** new nullable
  `message_threads.reported_user_id` (migration
  20270311120000_message_flag_reported_user, plain id, no FK, indexed).
  At flag time `inferReportedUserId` (message-safety.ts) records whom the
  flag is about when identifiable: sole staff author, named/sole-holder
  recipient, or author of a safeguarding-matched staff message. While
  flagged, a reported owner/admin/Principal/Head Teacher/deputy cannot
  see the thread (participant or overseer path), its flagged count or
  its safeguarding matches, is not alerted about it, and cannot clear
  the flag; clearing the flag clears reported_user_id. Ordinary
  participants keep existing access and still never see why it was
  flagged.
- **Remaining blocker:** the report/flag flow does not ask the reporter
  to name a person, so when inference is ambiguous (several staff
  authors, or several group holders and no reply yet) reported_user_id
  stays NULL and no exclusion applies. Reporter-names-person in the
  DTO/UI is the follow-up that closes that gap.

### Defaults applied (Voclain, 2026-12-18, slice 2)

- **HOD vs grading scheme:** HOD reviews/flags results and reads the
  scheme (grant added — guide/matrix already claimed it), but holds no
  grading write. Exam Officer, Principal and Head Teacher hold the full
  grading config permissions; grading service write gate is
  owner/admin/Principal/Head/Exam, read gate adds teacher/deputies/HOD.
  The academic-changes pipeline is kind-aware: grading/boundary/override
  kinds admit Principal/Head/Exam (preview, execute, routine apply,
  cancel, async commit-time recheck, grading reads); term/structure/
  enrolment/reopen/snapshot-restore stay owner/admin, so
  grading-scheme.update does not unlock them.
- **Head whole-school default:** no narrow default anywhere — seed,
  migrations, guide and matrix now say whole-school by default, stage
  restriction only on explicit assignment. No stage-assignment model
  exists yet, so nothing silently narrows Head/Assistant access; if a
  school needs a stage limit it must be modelled explicitly first.
- **Counsellor pass-to:** new `POST /behaviour/discipline/:id/pass`,
  counsellor-only, recipient-kind enum PRINCIPAL / HEAD_TEACHER / DEPUTY
  / CLASS_TEACHER, recipient verified against live roles (class teacher
  = form teacher of the student's current-term arm), reason required and
  recorded on the case + audit (`discipline.pass`, migration
  20270312120000_counsellor_pass_to). Passing neither decides nor withdraws; closed cases
  cannot be passed; re-pass overwrites holder, audit keeps the chain.
- **Deputy interpretations:** admissions review with no offer/reject
  (reject test added), attendance mark/correct whole-school (already in
  service, verified), urgent in-app announcements with withdraw-own and
  no mass email (already, tested), report approve/release retained but
  promotion status + principal's note gated to Principal/Head
  (`REPORT_CARD_PRINCIPAL_ONLY_ROLES`) — a deputy approving a final-term
  arm may need promotion statuses set first. Deputy bundle is now
  oversight minus Insights, flagged messages and grading writes.
- Help index regenerated from the updated guide at integration (exact
  regeneration verified against the cifix guide/index pair first); web
  report-card board may still show promotion/note controls to deputies —
  server now refuses (403), UI gating is a follow-up outside this slice.
  Counsellor pass-to likewise has no web UI yet — API + recorded reason
  only; the pass-to UI is a follow-up.

### Slice defaults3: mobile derivation + custom-role admission invariant

Mobile verified paths (head cebb734a): session derives nothing locally —
`apps/mobile/src/lib/auth/session.tsx` stores the API `staffMe()` response
(roles + flattened permissions) as-is; route gate `app/index.tsx` sends
staff to `/staff`; home bands in `app/staff/index.tsx` gate on
`dashboard.read` (school band, so oversight/deputies land on the oversight
band like web `/dashboard`), teacher ROLE for `/teacher-scope/*`, and
`showsMoneyBand` for bursar. Permission checks
(`src/lib/auth/permissions.ts`) match web (`*` or explicit string).

Divergence found and fixed: mobile still asked owner/admin where the API
had widened its service role lists for Sprint 3, so Principal/Head/Vice/
Assistant (and HOD/Exam/Counsellor/Secretary where applicable) were refused
screens the server would answer. `src/lib/auth/roles.ts` now mirrors the
named API lists (`isReportCardApprover` = REPORT_CARD_APPROVER_ROLES, also
announcement create/withdraw; `isDisciplineDecider`;
`canReadCompleteness` = completeness OVERSIGHT_READ_ROLES incl. HOD/Exam;
`canReadAnalytics` = analytics OVERSIGHT_READ_ROLES; `canReadStudents` =
STUDENT_READ_ROLES, writes stay owner/admin) and is applied in tabs,
destinations, home approve/term-health, reports, students (read vs Add)
and announcements compose/sent (mass-email choice stays owner/admin
because the email-preview endpoint is owner/admin only; urgent in-app is
open to deputies as the API allows). Tests: destinations.spec.ts Sprint 3
describe + cp4a.spec.ts leadership tab bar.

Known mobile gaps NOT fixed here (no screen exists to gate): Secretary/
oversight admissions (`admission.read`/`admission.review` have no mobile
destination; web home is `/admissions`), whole-school timetable read for
oversight/HOD (mobile timetable is the teacher's own-lessons screen), and
HOD form-review action surface (approvals list opens on
`reports.completeness.read`, which HOD holds; the arm detail actions were
not verified in this slice). Student detail screen gating for the widened
read roles likewise unverified — list/read endpoints are
STUDENT_READ_ROLES, writes owner/admin.

Custom roles: `admission.manage` implies `admission.review`.
`withImpliedAdmissionReview` in packages/types/src/permissions.ts is the
shared normaliser (pinned in permissions-coverage.spec.ts, incl. every
seeded system role already satisfying the invariant). There is no
role-permission create/edit endpoint in the API yet, so migration
20270313120000_custom_role_admission_review backfills existing custom
roles (school-scoped, is_system = false) with one `role.permission.auto-grant`
audit row per role, and a trigger on roles maintains the invariant (with
the same audit row, same transaction) on any future insert/update. A
future role CRUD endpoint must normalise through the helper and audit the
auto-grant so its response shows effective permissions.

Integration (2026-12-18): slices 1–3 combined onto cebb734a; the three
new migrations are ordered 20270311120000_message_flag_reported_user,
20270312120000_counsellor_pass_to,
20270313120000_custom_role_admission_review (renumbered from a shared
20270311 timestamp; all in-repo references updated). Audit-log RLS for
the custom-role auto-grant rows (school_id set, user_id NULL) is
unverified — no migration has been run anywhere.

## Rebase onto main 7ec9ae61 (18 Dec 2026)

Supersedes #637 (head 2d073b1d, base 8835d20c, dirty after #636 + #639 merged). 3-way merge: 8 overlapping files, only dashboard.service.ts conflicted (2 hunks) — kept #639 SQL aggregates/term bound + Sprint 3 viewer filtering (isOwnerAdmin gate on invitation count). Migrations 20270307 + 20270309-14 interleave with main 20270308 legacy_reminder_queue, no clash.
