# 2026-12-13 — Smart Attendance frontend/mobile

Stacked on backend `feat/smart-attendance-backend` @ `8913cfb`, contract 1.1
(`docs/modules/smart-attendance.md` on the backend branch). This branch is
`feat/smart-attendance-frontend`. Frontend/mobile only; no backend contract,
migration or permission changes. Backend gaps found are recorded below for
Codex, not worked around silently. `docs/CODEX_HANDOFF.md` is untouched —
the designated documentation integrator owns it during parallel work.

## What changed

- Web admin (`apps/web`, `(admin)/smart-attendance/`): overview dashboard,
  students workspace, staff clock-in/out workspace, events history,
  exceptions/corrections, stations admin, policy settings, reports/exports.
  House patterns throughout: `"use client"` pages, `apiFetch` via a
  `lib/smart-attendance/` wrapper, PageHeader/EmptyState/PageSkeleton/
  InlineAlert primitives, loading/empty/error states on every page.
  Existing register attendance (`/teacher/attendance`,
  `/reports/attendance`, `/settings/attendance`) is preserved untouched —
  Smart Attendance is gate presence, not the class register.
- Gate operator workspace (`/gate`, outside the admin shell so station
  operators who hold no admin-ish role can work it): station picker from
  `GET /stations?mine=true` with an explicit unassigned empty state,
  explicit IN/OUT toggle (direction is never auto-toggled and never
  inferred), identity confirmation from `POST /lookup` `displayName`
  before any `POST /scans`, large-format RECORDED / ALREADY_IN /
  NO_OPEN_VISIT states, invalid-card error, camera-permission-denial
  fallback to manual credential entry, USB/keyboard-wedge capture,
  session-expiry recovery, sound (WebAudio) + vibration where supported.
  Each new scan action sends a fresh UUID; a retry of the same action
  reuses it (contract idempotency), and double-confirm is guarded.
- Mobile (`apps/mobile`): staff smart-attendance screens — scanner, today
  overview, exceptions — on the existing staff navigation.

## Architecture decisions

- **Web scanning: native `BarcodeDetector` first, lazy `@zxing/browser`
  evaluated as the fallback.** `BarcodeDetector` is zero-dependency and
  fast where it exists (Chromium/Android), but absent on Safari/iOS, so it
  cannot be the only path. `@zxing/browser` covers the gap but is a real
  bundle cost on a page that must load instantly at a school gate, so if
  adopted it must be lazy-loaded only when the operator starts the camera
  and `BarcodeDetector` is unavailable — never in the initial bundle.
  Manual credential entry and keyboard-wedge capture are first-class
  paths regardless: a gate must never stop because a camera API did.
  Final dependency call is the maintainer's; no scanner library was added
  on assumption.
- **Mobile scanning: `expo-camera` + `expo-haptics`.** Neither is
  installed today; both are native dependencies, so this needs a new
  mobile build and cannot ship OTA-only. Haptics/sound feedback on
  RECORDED vs ALREADY_IN/NO_OPEN_VISIT is a safety feature at a busy gate,
  not decoration — the operator often cannot look at the screen.
- **Gate workspace is its own route, not an admin page.** Station
  operators (security/front desk) may hold neither the admin role set nor
  a teaching role. `/gate` requires staff sign-in plus a station
  assignment; the service-level operator gate in the backend remains the
  authority. Admin pages stay behind `presence.read` / `presence.review`
  / `presence.export` as the contract specifies.
- **Web offline is disabled, honestly.** The contract is online-only
  (`offlineEnabled: false`, no client timestamp, no offline route). The
  web UI surfaces that — policy page and gate both say scanning needs a
  connection — and never queues or simulates a scan it cannot record.
- **Native offline is provisional only.** Any future mobile offline queue
  must be encrypted at rest, clearly labelled provisional until the server
  accepts it, and designed with Codex against a backend offline route
  that does not exist yet. Extension points are labelled unavailable;
  nothing in this branch pretends offline scans are recorded.

## Shared-file claims (coordinate before merging)

- `apps/web/src/components/admin/nav-items.ts` (plus nav-groups /
  quick-actions / first-login-tour specs): one Smart Attendance entry,
  gated by `presence.read` and the attendance module; scanner entry for
  station operators.
- `apps/mobile` `_layout`, `app.config.*`, `package.json` and the
  lockfile: new staff routes and the `expo-camera` / `expo-haptics`
  native dependencies. Lockfile changes must not be claimed concurrently
  with another workstream.
- `docs/onboarding-guide.md`: a Smart Attendance section is drafted for
  the integrator to insert (see below); after insertion,
  `pnpm --filter @school-kit/ai help-index` must be run and its result
  committed, or CI fails (CLAUDE.md, FD-5a).

## Tests

- `e2e/tests/smart-attendance.spec.ts`: Playwright at desktop (1280px),
  tablet (768px) and mobile (360px). Gate: unassigned-station empty
  state, IN/OUT toggle, manual lookup → identity confirmation → recorded,
  cancel-records-nothing, ALREADY_IN, NO_OPEN_VISIT, invalid card,
  camera-denial fallback, rapid consecutive scans with fresh UUIDs and a
  double-confirm guard, session-expiry recovery. Admin: overview,
  students, staff, events, exceptions, stations, policy and reports each
  render populated, empty and error-with-retry; overview loading state;
  policy page offline honesty. Accessibility: accessible names, labelled
  manual entry, aria-live outcome announcement, keyboard-only path, focus
  return for the next person in the queue, no horizontal overflow at
  360/768/1280px. Screenshots to
  `test-results/smart-attendance/{desktop,tablet,mobile}-{overview,
  gate-scanner,confirmation,success,error,exceptions}.png`, also attached
  to the report.
- The spec is fully mocked at the HTTP boundary (`page.route`, fixture
  `sk_session` cookie, fictional records), following the
  checkout-v2-guardian / direct-bank-transfer-ui precedent: there are no
  smart-attendance seeding helpers in `e2e/fixtures/`, the backend is on
  the stacked branch, and scanning needs the platform flag + enabled
  policy + station assignment that no fixture can arrange today. The
  spec header records this and the assumed routes/accessible names.
- Authored without local execution (environment execution-risk
  restriction); hosted CI at the exact pushed head is the execution
  evidence and is recorded in the PR body. No merge or deployment without
  maintainer approval; backend and frontend must be qualified together
  before production.

## Risks

- Assumed UI copy/routes in the E2E spec may drift from the shipped pages;
  the spec header lists the load-bearing accessible names for the
  integrator to align in one pass.
- `BarcodeDetector` coverage means some gate devices will live on manual /
  wedge entry until the `@zxing/browser` decision lands; that path is
  tested as first-class, but throughput at a large school gate is
  unproven.
- Overview counts built from paged `/days` (≤100/page) are a snapshot
  race at large schools until a summary endpoint exists (below).
- Mobile native dependencies force a store build; schools on the old
  build get no scanner until they update.

## Codex gaps (backend, not fixed here)

1. **Dashboard aggregation:** no summary endpoint — overview counts
   require paging `GET /days` client-side. Recommend an aggregate
   endpoint, or accept bounded paging with explicit "as of" labelling.
2. **Display fields:** day/event DTOs carry `holderId` only. Students,
   staff, events and exceptions cannot show names (or class/arm, role)
   without client-side joins against permission-dependent APIs.
   Recommend `displayName` (+ class/arm for students, role for staff) on
   day/event DTOs. The E2E fixture already includes `displayName` so the
   spec survives either contract.
3. **Staff picker:** station admin needs a staff-user list source for
   `operatorId`; confirm which existing endpoint/permission the admin UI
   may use, or add one.
4. **Export:** `POST /exports/events` returns a bounded JSON page, not a
   file. Frontend renders CSV client-side from the audited page; confirm
   bounded-page export is the intended UX versus a full-range file
   export.

## Contract 1.2 adoption (2026-12-14)

Backend PR #619 advanced to `507cbe1a` with contract 1.2 read endpoints
under `/smart-attendance/read`. The frontend now consumes them; the four
Codex gaps above are closed by that contract and the workarounds they
forced are removed:

- **Dashboard aggregation (gap 1):** the overview reads
  `GET /read/dashboard` server totals per student/staff group
  (checked in, inside, late, completed minutes, missing check-out,
  review required, plus sequence exceptions) instead of paging
  `GET /days` client-side. Absences are never inferred.
- **Display fields (gap 2):** students, staff, events, exceptions,
  reports and offline reviews render the server-joined `person`
  identity (display name, class level/arm, staff roles), event
  `actorDisplayName`, and review operator/reviewer names, falling back
  to a short holder reference only when the server cannot name someone.
  Page search matches name and class/role context as well as reference.
- **Staff picker (gap 3):** station operator and schedule staff member
  are picked by name via `GET /read/operators` (debounced search).
  That endpoint is owner/admin only; a 403 degrades the picker to a
  read-only view of the current selection with an explanation rather
  than breaking the page for `presence.read`-only users.
- **Export (gap 4):** reports download the complete server-rendered
  CSV (`POST /read/exports/days.csv` / `events.csv`, house
  `apiFetchResponse` + `saveResponseAsFile` pattern, filename from
  Content-Disposition) instead of rendering one bounded JSON page
  client-side. Ranges over 10,000 rows are refused with
  `413 PRESENCE_EXPORT_TOO_LARGE` before download; the UI tells the
  admin to narrow the range or filters and retry.

Also fixed: the E2E manual-entry locator. `getByLabel(/card|credential|code/i)`
resolved to the camera `<video>` labelled "Camera view for scanning
cards and codes"; all four uses now target the textbox named exactly
"Type a card code manually". The camera accessibility label is
unchanged. Gate auth model and web-offline-disabled stance are
unchanged; no backend files touched.
