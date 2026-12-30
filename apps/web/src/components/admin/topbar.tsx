"use client";

import { Bell, HelpCircle, LogOut, Search, User as UserIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAuth } from "@/lib/auth/use-auth";
import { SchoolKitIcon } from "@/components/brand/schoolkit-mark";
import { SchoolLogo } from "@/components/school/school-logo";
import { InstallAppButton } from "@/components/pwa/install-app";

import { CommandDialog, useCommandDialogHotkey } from "./command-dialog";
import { QuickActionPills } from "./quick-action-pills";
import { DashboardTermSelector } from "./dashboard-term-selector";
import { MobileNav } from "./mobile-nav";
import type { NavItem } from "./nav-items";
import { useVisibleAdminNavItems } from "./sidebar";
import { ThemeToggle } from "./theme-toggle";

// `navItems`/`navLaterPhaseItems` pass straight through to MobileNav
// (undefined -> its admin defaults). The (admin) layout renders
// `<AdminTopbar />` with neither prop, unchanged. The teacher portal renders
// `<TeacherTopbar />` (components/teacher/topbar.tsx) instead, which supplies
// its own nav list here — see nav-list.tsx's header comment for why this
// exists.
//
// `mobileNavOpen`/`onMobileNavOpenChange` (both optional): lets a caller take
// over MobileNav's open state instead of this component owning it locally.
// Only the (admin) layout does this, so FirstLoginTour can force the drawer
// open/closed on mobile viewports where there's no persistent sidebar to
// spotlight directly. Omitted (TeacherTopbar's case, and any future caller
// that doesn't need this) -> falls back to an internal useState, identical
// to this component's behaviour before the tour existed.
//
// `onReplayTour` (optional): passed only by the (admin) layout's AdminShell,
// which already sits inside <TourProvider> and can call useTour() safely.
// AdminTopbar deliberately does NOT call useTour() itself — it also renders
// inside the teacher portal (via TeacherTopbar), which has no TourProvider
// ancestor, so an unconditional useTour() call here would throw for every
// teacher session. TeacherTopbar simply never passes this prop, so the Help
// menu's "Replay tour" item has nothing to call there and stays hidden — see
// its render check below, which also restricts it to owner/admin even when
// the prop IS present (bursar reaches this same admin shell as of 2026-08-02
// but the tour's steps spotlight admin-only nav items bursar's own filtered
// sidebar doesn't have, so replaying it would spotlight nothing real; a
// bursar/teacher-scoped tour is a separate follow-up, not built yet).
export function AdminTopbar({
  navItems,
  navLaterPhaseItems,
  mobileNavOpen: mobileNavOpenProp,
  onMobileNavOpenChange,
  onReplayTour,
}: {
  navItems?: NavItem[];
  navLaterPhaseItems?: NavItem[];
  mobileNavOpen?: boolean;
  onMobileNavOpenChange?: (open: boolean) => void;
  onReplayTour?: () => void;
} = {}) {
  const { school, user, roles, permissions, logout } = useAuth();
  const [commandOpen, setCommandOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const canReplayTour = Boolean(onReplayTour) && roles.some((r) => r.key === "owner" || r.key === "admin");
  const [internalMobileNavOpen, setInternalMobileNavOpen] = useState(false);
  const mobileNavOpen = mobileNavOpenProp ?? internalMobileNavOpen;
  const setMobileNavOpen = onMobileNavOpenChange ?? setInternalMobileNavOpen;
  useCommandDialogHotkey(() => setCommandOpen(true));

  // Only the (admin) layout renders this with neither `navItems` nor
  // `navLaterPhaseItems` set (TeacherTopbar always supplies its own) — so
  // this hook call's result is only ever used in that admin-shell case. It
  // still runs unconditionally (React hook rules), which is fine: it's a
  // cheap filter over useAuth()'s already-loaded permissions/roles.
  const visibleAdminNav = useVisibleAdminNavItems();
  const effectiveNavItems = navItems ?? visibleAdminNav.items;
  const effectiveLaterPhaseItems = navLaterPhaseItems ?? visibleAdminNav.laterPhaseItems;

  return (
    <header className="app-topbar flex h-16 items-center gap-2 border-b border-border/80 bg-card px-3 sm:gap-4 sm:px-6">
      <MobileNav
        showSectionSwitcher={navItems === undefined}
        items={effectiveNavItems}
        laterPhaseItems={effectiveLaterPhaseItems}
        open={mobileNavOpen}
        onOpenChange={setMobileNavOpen}
      />

      {/* From md up the sidebar carries the school's name and logo
          (SchoolBrand); the topbar repeats them only where there is no
          sidebar. */}
      <div className="hidden min-w-0 items-center gap-2 sm:flex md:hidden">
        <SchoolLogo className="h-7 w-7 shrink-0 rounded object-contain" fallback={<SchoolKitIcon size={28} />} />
        <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {school?.name ?? ""}
        </span>
      </div>

      <button
        type="button"
        onClick={() => setCommandOpen(true)}
        aria-label="Search or run a command"
        className="flex h-11 min-w-0 flex-1 sm:h-9 items-center gap-2 rounded-md border border-border bg-muted/50 px-3 text-sm text-muted-foreground hover:bg-accent/40 sm:max-w-sm"
      >
        <Search className="h-4 w-4 shrink-0" />
        <span className="hidden truncate md:inline">Search or run a command</span>
        <kbd className="ml-auto hidden shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] md:inline">
          ⌘K
        </kbd>
      </button>

      {/* A / B quick actions. The Ledger pill is permission-gated off the same
          filtered nav list the sidebar uses — see quick-actions.ts. */}
      <QuickActionPills onOpenCommand={() => setCommandOpen(true)} />

      <div className="app-topbar-controls flex shrink-0 items-center gap-1 sm:gap-2">
        <DashboardTermSelector />

        {/* Help + theme hide below sm: with the Install app button (#700)
            the controls row no longer fits a 360px phone — the account
            control was pushed past the right edge. Install stays visible
            (it is the tap target schools are told to use); guide/what's-new
            remain in the menu drawer and theme follows the device. */}
        <div className="hidden sm:block">
        <DropdownMenu open={helpOpen} onOpenChange={setHelpOpen}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Help">
              <HelpCircle className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuItem asChild>
              <Link href="/help/guide">Getting started guide</Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              {/* Signed-in only, every role (docs/modules/what-changed.md).
                  This menu is the teacher shell's route to it too, since
                  TeacherTopbar renders this same topbar. */}
              <Link href="/what-changed">What&apos;s new</Link>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              {/* External (marketing site), so a plain anchor rather than
                  next/link, and a new tab so the menu-opener doesn't lose
                  whatever page they were on. */}
              <a
                href="https://www.schoolkit.ng/demo"
                target="_blank"
                rel="noopener noreferrer"
              >
                Watch the demo
              </a>
            </DropdownMenuItem>
            {canReplayTour && (
              <DropdownMenuItem
                onSelect={() => {
                  setHelpOpen(false);
                  onReplayTour?.();
                }}
              >
                Replay tour
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        </div>

        <div className="relative">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Notifications"
            onClick={() => setNotificationsOpen((v) => !v)}
          >
            <Bell className="h-4 w-4" />
          </Button>
          {notificationsOpen && (
            <div
              className="absolute right-0 top-full z-40 mt-2 w-64 max-w-[calc(100vw-1.5rem)] rounded-md border border-border bg-popover p-4 text-sm text-muted-foreground shadow-lg"
              onMouseLeave={() => setNotificationsOpen(false)}
            >
              No notifications yet.
            </div>
          )}
        </div>

        <InstallAppButton />
        <div className="hidden sm:block">
          <ThemeToggle />
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="gap-2 px-2 sm:px-3">
              <UserIcon className="h-4 w-4" aria-hidden />
              {/* The name is `hidden sm:inline`, so below 640px this trigger
                  had NO accessible name at all — an icon-only button opening
                  the account/log-out menu. The sr-only twin carries the name
                  on mobile and is dropped at `sm` exactly where the visible
                  one appears, so the button is never both unnamed nor
                  double-named. */}
              <span className={user ? "sr-only sm:hidden" : "sr-only"}>
                {user ? `${user.firstName} ${user.lastName} — account menu` : "Account menu"}
              </span>
              <span className="hidden sm:inline">
                {user ? `${user.firstName} ${user.lastName}` : ""}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuLabel>
              <div className="flex flex-col">
                <span className="text-sm font-medium">
                  {user ? `${user.firstName} ${user.lastName}` : ""}
                </span>
                {user?.email && (
                  <span className="text-xs font-normal text-muted-foreground">
                    {user.email}
                  </span>
                )}
                <span className="text-xs font-normal text-muted-foreground">
                  {school?.name ?? ""}{roles.length ? ` · ${roles.map((r) => r.name).join(", ")}` : ""}
                </span>
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                void logout();
              }}
              className="text-destructive focus:text-destructive"
            >
              <LogOut className="mr-2 h-4 w-4" />
              <span>Log out</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <CommandDialog open={commandOpen} onOpenChange={setCommandOpen} items={effectiveNavItems} permissions={permissions} selectedModules={school?.modulePreferences?.selected} />
    </header>
  );
}
