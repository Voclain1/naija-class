# 2026-12-16 — Smart Attendance Phase 1: mobile discoverability + assigned-class access

Owner-approved Phase 1 on the existing stacked branches (no merge first):
backend `feat/smart-attendance-backend` (PR #619) and frontend
`feat/smart-attendance-frontend` (PR #621), both draft, neither merged,
deployed nor activated. Product decision: gate scanning and classroom
confirmation are two distinct checkpoints with separate records — gate
arrival never implies classroom attendance, a missing scan never implies
absence. Fingerprint postponed; the existing signed student ID-card QR
credential is the card for both checkpoints.

## What changed

- Backend (PR #619): `GET /smart-attendance/access` — the caller's
  server-resolved capabilities (`administer`, `overview`, `review`,
  `export`, enabled `gateStations`, `classroomArms`, school/platform
  switches) so clients stop guessing from role names. Gate access follows
  the station assignment alone; classroom arms are the form teacher's
  assigned active arms (every active arm for owner/admin).
  `GET /smart-attendance/classroom/:classArmId?day=` — one arm's roster with
  the classroom register mark beside the separate gate record; form teacher
  or owner/admin only, subject teacher 403, everyone else 404 (mirrors the
  daily register gate). Contract in `docs/modules/smart-attendance.md`;
  DTOs in `packages/types/src/smart-attendance/index.ts`. No migration.
- Mobile (PR #621): Smart Attendance destination in the staff navigation
  registry, shown only when `/access` grants a capability (dashboard fetches
  it non-persisted; failure hides only this entry). New hub screen renders
  exactly the granted sections — gate scanner (moved to `gate.tsx`,
  unchanged), classroom confirmation per assigned arm, school overview,
  own QR. New classroom screen shows confirmed/unconfirmed and gate state
  per student, with marking still in the existing class register until
  Phase 2. Traditional subject/class attendance untouched.

## Evidence

- Mobile: full suite 877/877 (82 files), including new destinations and
  access-helper specs; typecheck and lint clean.
- API/types: typecheck clean after building `@school-kit/db`, `@school-kit/ai`,
  `@school-kit/types`; ESLint clean on touched API files.
- Backend DB spec: new Phase 1 test (assigned/unassigned form teacher,
  subject teacher, presence.read reader, gate operator, owner without a
  station) added to `smart-attendance.service.spec.ts`; it needs PostgreSQL,
  so it runs in CI qualification, not locally in this workspace.
- No Android device qualification: no QA APK build yet (no Expo
  login/EXPO_TOKEN), unchanged from 2026-12-14.

## Next

Phase 2: classroom QR confirmation on the existing signed ID-card
credential plus controlled quick-roster, server-side idempotency, and
accepted/duplicate/invalid/revoked/replaced/wrong-class feedback. Phase 3:
gate/classroom reconciliation states. Merge order when the owner decides:
#619, then #621; deployment and activation remain separate decisions.
