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

## Deferred
Vice Principal (no such appointment role seeded — needs a product decision,
not invented here), admissions/inbox appointment at invite, plan/headroom
in shell (no plan data on auth DTO), teacher-shell nav regrouping.
