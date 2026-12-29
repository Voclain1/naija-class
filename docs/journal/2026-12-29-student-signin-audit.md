# 2026-12-29 — Student sign-in audit (#665 follow-up)

#665 shipped student web sign-in; the owed leg was a true-device check.
Automated QA (#703) now covers the signed-in student home at
PC/tablet/mobile and parent/staff blocking. This audit of the sign-in
surface found polish defects, fixed here:

- Student pages inherited the root "Parent Portal" title. New
  `student/layout.tsx` metadata: "SchoolKit — Student Portal".
- Password label wrapped the Show/Hide button, so the field's
  accessible name was "Password Show" (it caused the #703 student
  timeout). Labels are now `htmlFor`/`id`, button has `aria-pressed`.
- Admission number gets `autoComplete="username"`, school code
  `organization`, so password managers offer the right credential.
- Rate-limited sign-in (429) said "not right"; now says wait and retry.
  Wrong-credential copy stays deliberately unspecific.
- Sign out returns to `/student/login?school=<slug>` so the school
  code stays prefilled on shared phones.

Still owed: Voclain's real-device pass (install, camera, student
login on his phone). No fees/health added; money stays with parents.
