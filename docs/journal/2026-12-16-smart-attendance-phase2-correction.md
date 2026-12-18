# Smart Attendance Phase 2 — replay-feedback correction (2026-12-16)

Scoped handoff for the Phase 2 final correction on the stacked draft PRs
#619 (`feat/smart-attendance-backend`) and #621
(`feat/smart-attendance-frontend`). No merge, deployment, production
migration or activation.

## Issue

`resultFromEvent()` returns the stored confirmation outcome beside the
register's current mark. Mobile `describeConfirmResult()` displayed
"Confirmed in class" for every stored `CONFIRMED` outcome, so an exact
idempotent retry after the register had been corrected (e.g. to ABSENT)
misled the teacher.

## Correction

- Mobile feedback now compares the stored outcome with the current
  `classroomStatus`/`confirmationSource`: still present from the same
  source keeps normal success copy; corrected to ABSENT/EXCUSED (or mark
  removed) reports that the confirmation was recorded earlier but the
  register has since been corrected, with `confirmed: false`; re-marked
  present/late describes the current register honestly. Quick-roster
  results use the same helper and rules.
- No backend contract change was needed: the DTO already exposes the
  current status/source. The original ledger event, conflict policy,
  permissions, tenant isolation and Lagos handling are untouched.
- Backend regression test proves QR and quick-roster exact retries after
  ABSENT/EXCUSED corrections return the stored outcome beside the current
  mark, the ledger rows are unchanged (ids, outcomes, actors, timestamps,
  register-status snapshot, count), and the corrected marks stand.

## Evidence

- Mobile targeted specs: classroom-confirmation 11, access 2,
  destinations 26 — 39/39.
- Full mobile suite: 888/888 (83 files); mobile typecheck and lint clean.
- API typecheck clean (4 GB heap locally); ESLint clean on the touched
  backend spec. Backend DB test runs in #619 CI.
- Android device qualification remains outstanding (no QA APK).
