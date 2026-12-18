# 2026-12-19 — Staff attendance (Track 1 of 3)

Workstream: staff clock-in/out with leadership visibility. Branch
`feat/staff-attendance` from main `3aeefff9` (finance visibility live).
Draft PR only — no merge, deploy, migration run or activation without
Voclain's explicit approval. No real student/staff data used.

## Decisions

- Separate from Smart Attendance gate presence (#619/#621, untouched)
  and from student registers. Permissions `staff-attendance.clock`
  (own, every staff role), `.read` (whole school: owner/admin/
  Principal/Head/deputies), `.manage` (corrections: owner/admin/
  Principal/Head; deputies read only). Settings owner/admin via
  `school.update`.
- Lagos calendar days; late = after start (default 07:30) + grace
  (default 15m), snapshotted per record. `NOT_CLOCKED_OUT` /
  `NOT_CLOCKED_IN_YET` derived, never stored.
- Migration `20270317120000_staff_attendance`, additive, FORCE RLS,
  idempotent grants in sync with seed. Integrator renumbers if Smart
  Attendance migrations are renumbered past it.

## Claimed shared files

`packages/db/prisma/schema.prisma`, `packages/types/src/permissions.ts`,
`packages/types/src/index.ts`, `packages/db/src/seeds/system-roles.ts`,
`apps/api/src/app.module.ts`, `apps/web/src/components/admin/nav-items.ts`,
`apps/web/src/components/teacher/sidebar.tsx`,
`apps/api/src/modules/staff/staff-authority.spec.ts`,
`apps/api/src/__tests__/permissions-coverage.spec.ts`.
Not touched: Smart Attendance files, what-changed files,
onboarding guide / help index (parallel track owns those edits).

## Evidence

Recorded in the PR body: exact head, CI run, tests. Local verification
was limited to static checks in the authoring environment (no full
monorepo install); CI on the draft PR is the qualification gate.
