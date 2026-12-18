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
- Superseding reconciliation: the 51 frontend/mobile files from #621
  (head `9d2a33ce`, which already unions staff attendance #648 in
  nav-items/middleware/mobile destinations) were carried onto main
  `186c7ec9` (backend #650 merged, migrations 20270318-20270321) on
  `feat/smart-attendance-frontend-rebased`. No backend files, no
  deployment, production migration or activation in this step.
