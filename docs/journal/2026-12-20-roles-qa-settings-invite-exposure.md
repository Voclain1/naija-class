# Roles QA — settings/invite exposure, HOD/Exam/Counsellor surfaces (2026-12-20)

Continuation of the live roles QA (real Admin/Bursar/Principal/Teacher
accounts on Demo test) and PR #660. #660 gated the Settings hub cards,
the Settings nav item and the staff invite form. This change closes the
remaining direct-URL exposure for the specialist duties (HOD / Level
Coordinator, Exam Officer, Guidance Counsellor — appointment roles held
alongside Teacher) and every other narrow role:

- **Staff access** (`/settings/users`): rendered the Invite button and
  dialog to roles without `user.invite`; only the data load failed.
  Now gated on `user.invite` with a plain explanation.
- **School details** (`/settings/school`): editable form rendered for
  every admin-shell role; only Save was refused. Gated on
  `school.update`.
- **Health** (`/health`): search shell rendered for counsellor/HOD/exam/
  teacher. Health is owner/admin/health-officer only (#630); gated on
  `health.read`.
- **Store** (`/store`): shell/search/export rendered without
  `store.read`. Gated on `store.read`.
- **Admin Gradebook** (`/gradebook`): the any-class score picker was in
  a Teacher+HOD/Exam/Counsellor menu because every teacher holds
  `assessment-score.create` for their own subjects, and the picker let
  them browse every class. Nav item now also requires owner/admin role
  (`requiredRoleKeys`, filtered in the shared sidebar computation so
  mobile nav and quick actions agree); the page itself gates the same
  way and points teachers to their scoped `/teacher/gradebook`.
- **Grading scheme** (`/settings/grading`): HOD/deputies hold
  `grading-scheme.read` (review only) but met the full editor with a
  Save the API refuses. Page gated on read; editor renders read-only
  (controls disabled, submit guarded) without `grading-scheme.update`.
  Exam Officer/Principal/Head keep editing. Settings hub Grading card
  aligned to `grading-scheme.read`, matching the nav item.
- Shared `AccessGate` component: plain explanation, link to the role's
  own home, children not mounted until access is confirmed so denied
  roles never trigger the page's data fetches. No raw permission codes.

Dashboard: HOD/Exam land on `/reports`, Counsellor on `/behaviour`
(home-route), and `/dashboard` already redirects roles without
`dashboard.read` to their home (#660) — verified in code, unchanged.

Limits: UI gating only — API permissions unchanged (server already
refused writes/reads). Other settings sub-pages still rely on their own
API gates. Retest as HOD/Exam/Counsellor on the live site after deploy;
what-changed entry held until merged/deployed + Voclain content approval.
