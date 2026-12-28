# 2026-12-28 — Device QA viewports + topbar phone fit

Owner asked whether PC, mobile and tablet views were tested, then other
staff roles. Honest answer at the time: owner desktop only; mobile/tablet/
roles pending. This PR closes the automated half.

- New `e2e/tests/device-qa-viewports.spec.ts`: PC 1440, tablet 768,
  mobile 390 and 360; owner (dashboard, students, guardians, finance
  dashboard/invoices, admissions), teacher (attendance, dashboard),
  bursar (finance dashboard/invoices). Measures header AND main — the gap
  in phone-fit.spec.ts, which only measures `main *` at 390/430 as owner,
  so the #700 Install app button could push the account control off a
  360px phone unnoticed. Screenshots attached per role/width/page.
  Non-vacuity: measured-element and main-text guards.
- Topbar fix: Help and theme toggle hide below `sm`; Install app stays
  visible on phones (the tap target schools are told to use). Term
  selector narrows on phones. Guide/what's-new remain reachable via menu.

Still pending after this: real Android/iOS device pass (install prompt,
standalone launch, camera gate scan, push), parent/student portal roles,
remaining staff roles (principal, secretary, health, etc.) on the Demo
tenant with saved logins.
