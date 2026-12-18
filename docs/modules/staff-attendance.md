# Module: Staff attendance

## Purpose

Answer "which staff are in school today, who was late, who is absent and
who did not clock out" — for the owner, admins, Principal, Head Teacher
and deputies — while every staff member clocks themselves in/out and sees
their own record. Before this, SchoolKit had no staff attendance at all:
everything called "attendance" was student registers (see the
2026-12-19 staff/Smart Attendance report).

This is **not** Smart Attendance gate presence (`presence.*`, draft PRs
#619/#621): no ID-card gate scanning, no student presence, no classroom
confirmation. A self clock-in proves the signed-in account acted, not
physical presence at a gate; that limit is deliberate for v1 and stated
here so nobody oversells it. If gate presence lands later, it is a
separate record that could feed this one — the two must not be conflated
(gate arrival ≠ classroom attendance ≠ staff clock-in).

## Minimum to ship (this PR)

- `StaffAttendanceRecord`: one row per staff member per Africa/Lagos
  calendar day. Stored status `PRESENT | LATE | ABSENT | EXCUSED`;
  `NOT_CLOCKED_OUT` (clocked in, no clock-out, past day) and
  `NOT_CLOCKED_IN_YET` (today, before start + grace) are derived, never
  stored, so they cannot go stale.
- School settings: expected start minute (default 07:30 Lagos) and late
  grace minutes (default 15), owner/admin editable. Each record
  snapshots both, so changing the setting never rewrites past lateness.
- Clock in/out is idempotent: a double tap or retry returns the existing
  record and never moves the first clock-in. Clocking in after being
  marked absent/excused converts the day (audited, previous status kept
  in the audit metadata).
- Visibility, enforced by permission **and** a service role re-check:
  - `staff-attendance.clock` — own record only. Granted to every system
    staff role (owner by wildcard).
  - `staff-attendance.read` — whole-school day list with summary counts:
    admin, Principal, Head Teacher, Vice Principal, Assistant Head
    Teacher (owner by wildcard).
  - `staff-attendance.manage` — correct a day (mark present/late/absent/
    excused, fix times, note): admin, Principal, Head Teacher.
    **Deputies read only**, mirroring the grading-scheme split.
  - Start-time settings: `school.update` (owner/admin) — school settings
    stay out of the oversight bundles.
- Every clock-in, clock-out, correction and settings change is audited
  (`staff-attendance.*` actions, ids/statuses only, no note text).
- Web: `/staff-attendance` (admin shell, "Staff attendance" nav) and
  `/teacher/clock-in` ("My clock-in") share one page component: own
  today card + last two weeks for everyone; whole-school table only when
  the API answers the day list; correction select only when `canManage`.
- Tenant isolation: `school_id` on the table, FORCE RLS
  `tenant_isolation`, explicit `schoolId` filters, cross-tenant user id
  answers the same 404 as a missing one.

## Out of scope / deferred

- Mobile clock-in (staff app) — API is ready; the mobile surface needs
  its own slice and must not reuse the existing mobile
  `staff-attendance.ts` name, which is student-register marking.
- Leave requests/approvals, shift patterns, per-person start times,
  payroll deduction from lateness/absence, exports/reports, reminders
  ("you have not clocked out"), geolocation or gate/card proof.
- Overnight clock-out: a forgotten clock-out stays `NOT_CLOCKED_OUT`
  for a manager to correct on the day the person clocked in.
- Onboarding-guide/help-index update: deliberately left out of this PR
  because the parallel Smart Attendance track touches those files;
  add the guide section when the tracks integrate.

## Data model

- `schools.staff_attendance_start_minute` (default 450),
  `schools.staff_attendance_late_grace_minutes` (default 15), CHECKed.
- `staff_attendance_records` (see schema comment): unique
  `(school_id, user_id, date)`, indexes `(school_id, date)` and
  `(school_id, user_id, date)`, status/times/note CHECKs, FKs to schools
  and users (cascade), FORCE RLS, `app_user` grants.
- Migration `20270317120000_staff_attendance` (next after finance
  visibility `20270316`): additive only, idempotent permission grants
  kept in sync with `packages/types/src/permissions.ts` and
  `packages/db/src/seeds/system-roles.ts`. Smart Attendance's unapplied
  `20270304`–`20270306` migrations do not depend on this one; if they
  are renumbered past `20270317`, the integrator renumbers whichever
  lands second.

## API endpoints

All under `/staff-attendance`, AuthGuard + PermissionsGuard, service
role re-check on every route.

| Method | Path | Permission | Who |
|---|---|---|---|
| GET | `/me?from&to` (≤62 days, default last 14) | `staff-attendance.clock` | own record |
| POST | `/me/clock-in` | `staff-attendance.clock` | self, idempotent |
| POST | `/me/clock-out` | `staff-attendance.clock` | self, idempotent; 409 if not clocked in |
| GET | `/settings` | `staff-attendance.clock` | any staff (`canEdit` flag) |
| PUT | `/settings` | `school.update` | owner/admin |
| GET | `/?date=` | `staff-attendance.read` | owner/admin/Principal/Head/deputies |
| PUT | `/:userId/:date` | `staff-attendance.manage` | owner/admin/Principal/Head |

DTOs: `packages/types/src/staff-attendance/`. Errors are the standard
`{ error: { code, message } }` shape with sub-codes (`NOT_CLOCKED_IN`,
`FUTURE_DATE`, `TIME_OUTSIDE_DAY`, `TIMES_WITH_ABSENCE`, …).

## Acceptance criteria

1. A teacher clocks in at 07:20 Lagos → Present; at 07:50 with a 07:30
   start and 15m grace → Late. Clock-out records worked minutes.
2. Owner/admin/Principal/Head/deputies see today's whole-school list
   with present/late/absent/excused/not-clocked-out counts; a teacher
   gets 403 on the list and sees only their own record.
3. Deputies cannot correct (403); Principal/Head/admin can, and the
   correction is audited and badged "corrected".
4. Yesterday's open record shows "Did not clock out" (with "was late"
   when applicable); today before start+grace shows "Not clocked in
   yet", after it "Absent".
5. Double clock-in/out does not move the first time or error.
6. Changing the start time does not change past days' lateness.

## Risks

- Self clock-in is honour-system (account, not gate). Mitigation: stated
  plainly here and in the PR; Smart Attendance remains the supervised
  path.
- Whole-school list loads every active staff member for the day —
  fine at big-school staff counts (hundreds), indexed by
  `(school_id, date)`; paginate only if a school's staff list proves
  otherwise.
- Shared-file claims (parallel protocol): schema, permissions,
  system-roles seed, types barrel, `app.module.ts`, admin nav-items,
  teacher sidebar, staff-authority + permissions-coverage specs. No
  Smart Attendance (#619/#621) or what-changed files touched.
