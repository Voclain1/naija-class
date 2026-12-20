# 2026-12-21 — Parent premium redesign, student web sign-in, teacher pills

Voclain: parent dashboard looked "cut and join", bottom menu "1990 style",
OPay screenshot as inspiration; remove copy saying the student app is
unreleased/cannot log in; student sign-in missing on the site; teacher
dashboard needs 4–6 important-page pills like admin.

## Parent home (`apps/portal/src/app/page.tsx`)
- Full-width emerald gradient family-balance hero (balance, due line,
  View fees pill, homework/latest-notice chips).
- One clean quick-actions card: 4-column circular icon buttons — Fees,
  Attendance, Homework, Results, Messages, Notices, Calendar, Store —
  with unread badges.
- Children as premium cards: gradient initial avatar, class, attendance
  and balance pills, chevron.
- Call-the-school as a full-width pill. No data or API change; every
  figure still comes from the same summary reads, silent on failure.

## Bottom nav (`portal-nav.tsx`)
- Floating rounded-full pill bar, icon + label per item, active item
  filled emerald, red unread badges. Top nav becomes matching pills.

## Student sign-in on the site (new)
- Verified first: there was NO web student sign-in. The school site's
  Students card was a dead div ("Sign in on the SchoolKit app"), and the
  app is not in the stores — so a student could not sign in without
  stress. The student API itself (school code + admission number +
  password, `/me`, `/me/attendance`) already existed for mobile.
- New `/student/login` (school code prefilled from the school site),
  `/student` home (name, class, attendance by term, sign out), and an
  allowlisted `/api/student-session/*` proxy holding the token in an
  httpOnly host-only cookie — never in page JS. Fees deliberately not
  proxied: money stays with parents.
- Middleware routes `/student` + `/student/login` on school addresses,
  guarded by the student cookie, never the guardian one.
- School site Students card + sign-in menu now link to student sign-in.
- Parent-portal pilot copy removed; card now says the student signs in
  on the school website or app. Spec updated to pin the new copy and
  forbid the pilot wording returning.

## Teacher dashboard
- Six quick pills under the header: Attendance, Gradebook, Homework,
  Lesson notes, My timetable, Messages.

## Gates
- Draft only. No merge/deploy without Voclain's preview approval.
- Student web home is intentionally v1 (profile + attendance);
  timetable/homework/results detail remain app/parent surfaces until
  Voclain asks for the full web student portal.
- True-device check of the new parent home/bottom nav still owed.
