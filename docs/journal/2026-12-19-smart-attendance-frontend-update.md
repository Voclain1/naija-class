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
- Continuation: staff attendance #648 merged to main `68e7bf62`;
  backend reconciliation landed via #650 (merged, main `186c7ec9`,
  migrations `20270318`–`20270321` after staff `20270317`, presence
  grants admin read/review/export, Principal/Head read+review,
  deputies read-only). Original backend draft #619 was closed
  unmerged (branch preserved) after a merge-artifact fix
  (`919b59a6`: schema brace + `PRESENCE_PERMISSIONS` export restored)
  proved the combined tree green. This frontend branch re-synced from
  that head (`9d2a33ce`) and is retargeted to current main; the
  backend journal file is aligned byte-for-byte with main so the diff
  is frontend-only. Qualification draft #649 (same head vs main) is
  superseded by #621 itself once retargeted — close unmerged, do not
  merge it. Draft stays draft: no merge to main, deployment,
  production migration or activation without maintainer approval.
  Virgo Fidelis: no real session/scan/save. Gate arrival != classroom
  attendance; missing scan != absence; fingerprint postponed.
  Android device qualification still outstanding.
