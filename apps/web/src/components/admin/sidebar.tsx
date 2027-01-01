"use client";

import { usePathname } from "next/navigation";

import { PoweredBySchoolKit, SchoolBrand } from "@/components/school/school-brand";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";

import { isSchoolModuleVisible, LATER_PHASE_ITEMS, NAV_ITEMS, type NavItem } from "./nav-items";
import { BranchSwitcher } from "./branch-switcher";
import { PlanStatusChip } from "@/components/plans/plan-status-chip";

import { NavList } from "./nav-list";

// The (admin) shell is no longer owner/admin-exclusive — bursar reaches it
// too (see (admin)/layout.tsx's RequireAuth roles), but bursar's permission
// set (PHASE_3_BURSAR_PERMISSIONS) is finance-only: no academic, roster,
// staff, or school-settings access. Rather than assume "reached the admin
// shell" implies "sees every admin nav item" (true only for owner/admin
// today), filter NAV_ITEMS against the signed-in user's actual permissions.
// Shared between AdminSidebar (desktop rail, below) and AdminTopbar (which
// hands the same list to MobileNav for the hamburger drawer) — one
// visibility computation, two render targets, mirroring the teacher
// portal's useTeacherNavItems() in components/teacher/sidebar.tsx.
export function useVisibleAdminNavItems(): { items: NavItem[]; laterPhaseItems: NavItem[] } {
  const { permissions, roles, school } = useAuth();
  const selected = school?.modulePreferences?.selected;
  const items = NAV_ITEMS.filter(
    (item) =>
      isSchoolModuleVisible(item.module, selected) &&
      (!item.requiredPermission || hasPermission(permissions, item.requiredPermission)) &&
      (!item.requiredAnyPermission ||
        item.requiredAnyPermission.some((p) => hasPermission(permissions, p))) &&
      (!item.requiredRoleKeys ||
        item.requiredRoleKeys.some((key) => roles.some((r) => r.key === key))) &&
      !(item.hiddenWithPermission && hasPermission(permissions, item.hiddenWithPermission)),
  );
  // "Coming soon" placeholders are only meaningful to owner/admin — bursar's
  // narrow finance scope has no bearing on any of them (today: AI Tutor —
  // see LATER_PHASE_ITEMS).
  const isOwnerOrAdmin = roles.some((r) => r.key === "owner" || r.key === "admin");
  return { items, laterPhaseItems: isOwnerOrAdmin ? LATER_PHASE_ITEMS : [] };
}

// Desktop-only persistent rail — hidden below md. Below md, mobile-nav.tsx's
// hamburger + drawer is the equivalent navigation surface (see topbar.tsx).
export function AdminSidebar() {
  const pathname = usePathname();
  const { items, laterPhaseItems } = useVisibleAdminNavItems();

  return (
    <aside className="schoolkit-rail hidden w-64 shrink-0 border-r border-border/80 bg-card md:flex md:flex-col">
      <div className="flex h-16 items-center border-b border-border/80 px-5">
        <SchoolBrand />
      </div>
      <BranchSwitcher />
      <PlanStatusChip />
      <NavList pathname={pathname} items={items} laterPhaseItems={laterPhaseItems} />
      <PoweredBySchoolKit />
    </aside>
  );
}
