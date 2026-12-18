# 2026-12-19 — Smart Attendance bring-up-to-date (#619/#621)

- Merged current main (`3aeefff9`, finance visibility) into
  `feat/smart-attendance-backend` (#619); no textual conflicts. Draft
  stays draft: no merge to main, deployment, production migration or
  activation. Virgo Fidelis: no real session/scan/save.
- Renumbered the never-applied Smart Attendance migrations after main's
  `20270316120000_finance_visibility_grants`:
  `20270317120000_smart_attendance`,
  `20270318120000_presence_extensions`,
  `20270319120000_classroom_confirmation`; rehearsal spec baseline
  updated (now replays roles/health/finance before presence).
- Presence grants decision: admin read/review/export; Principal/Head
  read+review (no export); deputies read-only. Seed, permission bundles
  and `20270320120000_presence_role_grants` kept in sync;
  staff-authority spec pins the deputy exclusion.
- Invariants unchanged: gate arrival != classroom attendance, missing
  scan != absence, fingerprint postponed. Android device qualification
  still outstanding.
