# Smart Attendance — current-register-state replay fix (2026-12-17)

Scoped handoff for the targeted replay correction on the stacked draft
PRs #619 (`feat/smart-attendance-backend`) and #621
(`feat/smart-attendance-frontend`). No merge, deployment, production
migration or activation.

## Issue

`resultFromEvent()` fell back to the event's historical
`registerStatus` when no current attendance mark existed, so replaying
a confirmation after the mark was removed reported the historical
snapshot as though it were still the current register state. Mobile
`CONFLICT` feedback also described a null current status as "absent".

## Correction

- Backend: `classroomStatus`, `confirmationSource` and `confirmedAt`
  now report the current mark only, or `null` when no mark stands. The
  stored event keeps its original outcome, historical snapshot, actor,
  timestamp, source, card id and idempotency key; ledger rows are never
  updated or deleted.
- Mobile: `CONFLICT` replay with `classroomStatus === null` explains
  the original conflict, that no mark currently stands, that the retry
  confirmed nobody, and to check the register. PRESENT/LATE/ABSENT/
  EXCUSED wording unchanged.

## Evidence

- Backend DB regression test: QR confirm, CONFLICT against manual
  ABSENT, and quick-roster confirm; all marks removed; exact replays
  return original outcomes with null current state; ledger snapshot
  identical afterwards, no extra events, register still empty.
- Mobile: targeted feedback spec 13/13; full suite 890/890 (83 files);
  typecheck and lint clean.
- Android device qualification remains outstanding (no QA APK).
