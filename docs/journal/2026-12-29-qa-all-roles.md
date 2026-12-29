# 2026-12-29 — QA: all staff roles + parent/student

Continuation of the 2026-12-28 device QA (#702: owner/teacher/bursar
PC/tablet/mobile fit, live). Live QA could not sign in as the other Demo
roles (no saved logins), so they stayed pending. This adds automated
coverage instead of pretending:

- `e2e/tests/qa-all-roles-menu-blocked.spec.ts`
  - Base roles: admin, teacher, bursar, health officer, librarian,
    house master, storekeeper, secretary.
  - Appointment duties on a teacher main role: principal, head teacher,
    vice principal, assistant head, HOD, exam officer, guidance
    counsellor, admission officer, inbox officer.
  - Each: real invite → accept → sign-in on a fictional school (all
    modules on), home page swept at 1440/768/390/360 (header+main past
    the right edge, sideways scroll, non-vacuity guards, screenshots),
    PC menu contains their area and not their forbidden areas
    (settings/finance/health as applicable), and PATCH schools/me is
    refused 403 for every non-owner/admin role.
  - Parent portal: children list + child page swept; student area and
    staff app blocked.
  - Student portal: signed-in home swept; no finance/health/settings/
    staff in menu; parent area and staff app blocked.
- `e2e/fixtures/db.ts`: `setStudentPortalPassword` fixture (known hash)
  so the student screens can be reached without an invite round-trip.

First CI run red (e2e shard 3/5), three causes, fixed on the branch:

- Nav selector: the staff menu folds into families and a closed
  section's links are not in the DOM, so reading `aside a` once only saw
  the open section. `menuPaths` now opens each folded section in turn
  and unions the links.
- Parent overflow (real product fix, not a weaker oracle): the balance
  hero's decorative circle sat at `-right-10`, 24px past a phone's right
  edge. Now `-right-4` (bleed kept, ends at the edge); same fix on the
  student home hero, which had the identical circle.
- Student timeout: `getByLabel("Password", { exact: true })` never
  matched — the label wraps the Show/Hide button, so its accessible
  name is "Password Show". Fill `input[type="password"]`, and fail fast
  with the page's alert text if sign-in is refused.

Still pending (honest): real Android/iOS device pass — install prompt,
standalone launch, icon/splash, camera gate scan, push, file upload.
Emulated widths are not a device pass.

Shard timeout fix: shard 3/5 was cancelled at the 40-minute job limit —
all four tests (20+20+10+10m timeouts) sat in one file and Playwright
shards by file with workers=1/not fullyParallel, so one shard carried
every role. Split into qa-roles-{base-a,base-b,appt-a,appt-b,appt-c,
student}.spec.ts + parent in the original file, shared helpers in
e2e/fixtures/qa-roles.ts. Also faster: home loads once then resizes
(no reload per viewport), menu read without re-navigating, waits
120s->30s fail-fast, group timeouts 8m/6m. Coverage unchanged.

Third CI run red (shard 3/5, 32m; other shards 4-7m), three causes from
the Playwright report artifact, fixed on the branch:

- base-a timeout 8m x3 retries: a newly invited admin lands on
  /dashboard with the first-login tour modal over the sidebar, so
  menuPaths' section click waited for actionability until the test
  timeout. Invited sessions now apiCompleteTour first (as loginAsAdmin
  does for the owner), and section clicks are bounded at 5s fail-fast.
- appt-c invite refused: admission_officer / inbox_officer are NOT
  invite appointments (invite DTO deliberately excludes them; they are
  appointed from settings). The cases now grant via
  PUT admissions/officers / PUT messages/settings/staff after accept,
  then re-login.
- student measured guard: student portal home has 15 measurable
  header/main elements (hero + attendance card + sign-out, no sidebar),
  under the staff floor of 20. sweepHome takes an explicit lower
  non-vacuous floor (10) for that page; main-text guard unchanged.
