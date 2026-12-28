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

Still pending (honest): real Android/iOS device pass — install prompt,
standalone launch, icon/splash, camera gate scan, push, file upload.
Emulated widths are not a device pass.
