# 2026-12-19 — Smart Attendance bring-up-to-date (#619/#621)

- Merged current main (`3aeefff9`, finance visibility) into
  `feat/smart-attendance-backend` (#619); no textual conflicts. Draft
  stays draft: no merge to main, deployment, production migration or
  activation. Virgo Fidelis: no real session/scan/save.
- Renumbered the never-applied Smart Attendance migrations after main's
  `20270316120000_finance_visibility_grants`:
  `20270318120000_smart_attendance`,
  `20270319120000_presence_extensions`,
  `20270320120000_classroom_confirmation`; rehearsal spec baseline
  updated (now replays roles/health/finance before presence).
- Presence grants decision: admin read/review/export; Principal/Head
  read+review (no export); deputies read-only. Seed, permission bundles
  and `20270321120000_presence_role_grants` kept in sync;
  staff-authority spec pins the deputy exclusion.
- Invariants unchanged: gate arrival != classroom attendance, missing
  scan != absence, fingerprint postponed. Android device qualification
  still outstanding.
- Main then moved again: staff-attendance clock-in/out merged (#648,
  `68e7bf62`, migration `20270317120000_staff_attendance`). Smart
  Attendance migrations shifted +1 to `20270318`–`20270321` to stay
  after it; presence grants unchanged and distinct from
  staff-attendance.* permissions. Conflicts in permissions, system
  roles, staff-authority spec and schema resolved keeping both.
