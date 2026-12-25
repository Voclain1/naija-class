# 2026-12-25 — Students + Admissions slideovers (scoped handoff)

Workstream: detail-slideover wave 2 (Students, then Admissions), per the
slideover map. Branch `feat/students-admissions-slideovers`, base main
`c5b62001f1b6fe08b55de09a0aafa1dc509f48d8` (#683 merged). Draft only — no
merge, no deploy without maintainer preview and explicit approval.
Fictional data only. Open PRs at preflight: #682 (messaging), #652
(Dependabot), #623/#624 — none claims these paths. No migration, no schema
change. Shared surfaces claimed: `packages/types` (admissions checklist +
student summary DTOs), students/admissions API reads, web slideover shell
and the four list pages that use it, onboarding guide + help index.

## What was built

1. **Shared shell** (`components/shared/detail-slideover.tsx` +
   `lib/slideover/detail-slideover.ts`): right panel / full-width phone
   sheet (360/390 containment, safe-area padding), sticky header with
   status and "3 of 42" position, Prev/Next inside the current filtered
   list, Esc/overlay close, focus trap, focus returns to the opening row,
   body scroll lock. `useSlideoverParam` puts the record in the query
   string: opening pushes (Back closes the panel), Prev/Next replace (one
   Back still closes), deep links reopen, filters/scroll preserved.
2. **Students**: row/name opens `?student=<id>` over the roster (selected
   row highlighted). Lazy one-record load: `GET /students/:id` (existing
   role gate, exam-officer minimisation) plus new
   `GET /students/:id/slideover-summary` for the gated sections —
   attendance snapshot (owner/admin/leadership, the attendance summary's
   roles), fee outstanding + wallet (default finance viewers, or
   invoices/student_credit grants independently), health link boolean
   (owner/admin/health officer; no health content in the panel, the
   audited read stays on the full profile). Null section = not drawn.
   Teacher scope unchanged: teachers keep their own-arm surfaces and have
   no whole-school student read.
3. **Admissions**: row opens `?application=<id>` over the queue (admin and
   teacher pages; status tab preserved). Applicant/guardian facts, desired
   class, documents checklist with % complete and missing list, and the
   existing `AdmissionActions` unchanged (review/assessment/result for
   `admission.review` incl. deputies; offer/reject/withdraw/acceptance
   for `admission.manage`; Admit for `admission.admit`). The checklist is
   computed server-side in `AdmissionsService.get` from the school's form
   (settings read is owner/admin only; deputies still see the %), labels
   and presence only — opening a document stays
   owner/admin/Admissions-officer through the audited signed link. The
   full application page now shows the same checklist component.
4. **Finance/HR panels onto the shell**: transaction (#677) and employee
   slideovers keep their content/actions; they gain the focus trap,
   focus return, position label and Back-closes behaviour they lacked
   (both previously used `router.replace` for open, so Back left the
   page, and neither trapped or returned focus).

## Decisions and preserved rules

- Admissions documents gate preserved as built, not narrowed: owner,
  admin **and** the appointed Admissions officer can open; deputies
  review/decide within current permissions without opening documents.
- No new permissions, no widened reads: every section reuses an existing
  server gate or returns null. Money figures are API-computed kobo.
- Attendance snapshot is the classroom register only; gate scans are not
  shown as attendance and a missing mark is never an absence.

## Tests

- Web unit: `lib/slideover/detail-slideover.spec.ts` (queue stepping,
  position, deep-link URL, documents/health role gates).
- API integration: admissions checklist %/missing + deputy cannot open;
  student summary gates for owner/deputy/deputy-with-invoices-grant/
  secretary/exam officer/teacher/cross-school.
- Onboarding guide updated; help index regenerated (byte-identical
  replication of the generator verified before the guide edit).
- Not run locally: full typecheck/lint/unit/build and Playwright (no
  pnpm/node_modules in the authoring environment) — CI on the PR head is
  the evidence. Authenticated/device (360/390) pass still owed before
  merge; preview is a fictional mock, not the live UI.

## Tomorrow's first task

Maintainer preview of the draft PR; then device pass (360/390, Back,
focus return) on a fictional tenant before any merge decision.
