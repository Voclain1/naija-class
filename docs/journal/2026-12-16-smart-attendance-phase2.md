# 2026-12-16 — Smart Attendance Phase 2: classroom QR + quick-roster confirmation

Owner-approved Phase 2 on the existing stacked branches (backend PR #619,
frontend PR #621), both draft, neither merged, deployed nor activated.
Gate scanning and classroom confirmation remain separate checkpoints; the
same signed student ID card works at both. No real attendance session,
real card scan or production data was touched.

## What changed

- Backend (PR #619): `POST /smart-attendance/classroom/:classArmId/confirm-qr`
  and `confirm-roster`, form-teacher/owner-admin only (subject teacher 403,
  presence.read and gate operators 404), gated by the platform switch and
  school policy. The existing ID-card credential is validated server-side
  (signature, school, cancelled/replaced, academic-year window, holder
  kind, student status, roster eligibility) with named rejection reasons.
- Provenance: `attendance_records.source`
  (`MANUAL_REGISTER`/`STUDENT_QR`/`QUICK_ROSTER`, existing rows backfilled
  manual; manual corrections restamp manual) plus the append-only
  `classroom_confirmation_events` ledger (migration
  `20270306120000_classroom_confirmation`, SELECT/INSERT runtime role,
  tenant-purge delete pattern). Conflict policy: QR/roster never overwrite
  a manual mark — PRESENT/LATE answers ALREADY_CONFIRMED, ABSENT/EXCUSED
  answers CONFLICT and the register corrects it. Client-UUID idempotency
  with stored-outcome replay; per-student-day locking for concurrency.
- Lagos day: `resolveTermForDate` resolves today in Africa/Lagos, fixing
  the 00:00–01:00 window without weakening future-date refusal.
- Mobile (PR #621): classroom screen gains camera QR scanning (manual code
  fallback), distinct visual/haptic feedback per outcome, and quick-roster
  selection of unmarked students with review before confirming and
  per-student results. Network failure retains the exact request for a
  safe retry; nothing shows as confirmed before the server answers, and
  there is no offline classroom queue. Traditional register untouched.
- Docs: module contract Phase 2 section; onboarding guide classroom
  confirmation copy + regenerated help index.

## Evidence

- API/types/db/ai builds and API typecheck clean; ESLint clean on touched
  API files. New DB tests in `smart-attendance.service.spec.ts` cover QR
  confirmation/source/ledger/replay/concurrency, every card failure state,
  wrong school/class, permission matrix, tenant isolation, manual-mark
  conflict and correction, quick-roster batch outcomes/replay, and Lagos
  midnight — they need PostgreSQL and run in CI qualification.
- Mobile: targeted specs (classroom-confirmation 6, access 2, destinations
  26) pass; full suite, typecheck and lint results recorded in the PR
  handoff. No Android device qualification: no QA APK build yet (no Expo
  login/EXPO_TOKEN), unchanged.

## Next

Owner review of Phase 2 before Phase 3 (gate/classroom reconciliation) or
any merge/release step. Merge order when decided: #619, then #621;
deployment, production migration and activation remain separate decisions.
