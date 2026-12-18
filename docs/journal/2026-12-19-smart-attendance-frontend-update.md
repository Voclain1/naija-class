# 2026-12-19 — Smart Attendance frontend bring-up-to-date (#621)

- Merged updated backend (#619, itself merged with main `3aeefff9`) into
  `feat/smart-attendance-frontend`. Conflicts resolved keeping both
  sides: mobile destinations (Smart Attendance entry + Sprint 3
  completeness gate) and its spec (Smart Attendance + Sprint 3 role
  suites); nav-items, staff home, onboarding guide and help index
  merged (help index regenerated with the repo script).
- Presence grants: admin read/review/export; Principal/Head
  read+review; deputies read-only — nav remains permission/capability
  driven, never role-name guessing.
- Draft stays draft: no merge to main, deployment, production
  migration or activation. Virgo Fidelis: no real session/scan/save.
  Gate arrival != classroom attendance; missing scan != absence;
  fingerprint postponed. Android device qualification outstanding.
