# Roles QA fixes — 2026-12-20

Live QA with real Admin/Bursar/Principal accounts (Demo test) surfaced:

- **Bursar dashboard (high):** a role without `dashboard.read` reaching
  `/dashboard` met "Could not load dashboard" (403). The page now redirects
  to that role's home (`homeRouteForRoles`, bursar → `/finance/dashboard`)
  and does not fetch the dashboard.
- **Settings exposure (high):** Settings nav was gated on `school.read` and
  the settings hub showed almost every card ungated. Nav now requires
  `school.update`; hub cards each require the permission their area needs
  (bursar keeps Fee catalog, Discounts and My profile only).
- **Admin invite:** the invite form is no longer offered to roles without
  `user.invite` on direct URL; "Admin"/"an admin" copy corrected to
  "Administrator"/"an administrator" (only the owner invites administrators).
- **Permissions matrix copy:** Principal/deputy rows no longer promise a fees
  summary (finance visibility is off by default since 2026-12-19); Teacher
  row no longer claims a health note (health records are owner/admin/health
  officer only).
- **Staff counts:** "Total staff" now includes pending invitations, matching
  the rows listed beneath it.
