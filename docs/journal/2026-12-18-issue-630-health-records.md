# 2026-12-18 — Issue #630 health records (scoped journal)

## Today's outcome

Draft PR for #630 from main `67813f29` (release 28): admission guardian +
health capture on the existing `health_profiles` record, access tightened
to owner/admin/health-officer only. Not merged, not deployed.

## Decisions

- Reuse `health_profiles` (Phase 9 CP3, RLS forced) instead of a new table;
  forward migration `20270315120000_student_health_admission` adds emergency
  contact, doctor notes and consent state, adds `health.write`, and strips
  health permissions from every role except admin/health_officer (owner is
  the wildcard), including custom roles.
- Voclain's #630 access decision supersedes CP3 teacher-note and
  guardian-portal health reads: routes removed, teacher/portal UI stubbed
  (snapshot push cannot delete files). Sickbay sent-home guardian
  notifications keep working; they carry no health detail.
- Every health read/write audited with ids/counts/field names only.
- Bulk admission captures guardian + allergies/emergency phone per row;
  full record completed on the Health tab. Guided/server intake and CSV
  import capture deferred.

## Stuck on

- Local typecheck/tests not run in the snapshot staging environment; CI on
  the draft PR is the evidence. Recheck migration ordering against open
  PRs #619/#621 (Smart Attendance) before any merge.

## Tomorrow's first task

Maintainer review of the draft PR; confirm the teacher/portal removal is
the intended reading of the #630 access decision before merging.
