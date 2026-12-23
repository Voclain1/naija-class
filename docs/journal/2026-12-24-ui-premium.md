# 2026-12-24 — UI premium sprint (draft)

Owner direction: remove the What's new button from dashboard tops (sidebar,
topbar/Help and ⌘K keep it), resort the staff menu so important school
activities are fastest to locate, add dashboard hero shortcuts, and lift the
parent and student dashboards from draft-looking to premium using the owner's
reference images (clean profile cards, tinted icon chips, soft layered
surfaces) while keeping SchoolKit emerald identity. Device pass is next
priority after this.

- Menu: explicit family + page priority in nav-groups.ts — Dashboard, Fees &
  payments, Students, Academics, Examinations & results, Communication,
  Staff, Student welfare, Facilities, Reports, School setup; My profile and
  What's new close. Permission filtering still happens first.
- Hero shortcuts: Fees, Timetable and Admissions added (permission + module
  gated like the rest); teacher pills lose What's new, gain My classes,
  Report cards and Calendar.
- Parent home: layered emerald balance hero, tinted quick-action chips,
  larger ringed child avatars, deeper card shadows. Student home: profile
  hero with class/admission/active pills, attendance rate bar. No fees or
  health for students.
- Evidence: focused vitest 40/40 (nav-groups, dashboard-actions, nav-items);
  web + portal typecheck clean after building @school-kit/types/ui; preview
  mock at 390px, scrollWidth 390 (no overflow), fictional data, labelled
  mock — not a live screenshot. Live role/device QA remains the next step.
