"use client";

// Persistent parent navigation (2026-12-19 portal audit, PR1): subpages used
// to lose the global nav entirely, so a parent deep in results or messages
// had only a back link. This renders on every signed-in parent page: a top
// bar on wider screens, a bottom bar on phones (thumb reach, 44px+ targets),
// unread badges, and — for families with more than one child — a child
// switcher that keeps the current section (attendance stays attendance).
//
// It fetches its own children/unread counts and stays silent on failure:
// navigation must never take a page down, and a missing badge is honest
// where a fake zero would not be. On a 401 it renders nothing — the page
// itself owns the redirect to sign-in.

import Link from "@/components/portal-link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import type {
  AnnouncementFeedResponse,
  PortalMessageListDto,
  PortalStudentDto,
} from "@school-kit/types";

import { childIdFromPath, stripParentsPrefix, switchChildPath } from "@/lib/parent-home";
import { usePortalRouter } from "@/lib/portal-router";


const NAV_ICONS: Record<string, string> = {
  Home: "m4 11 8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1v-9Z",
  Child: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 9a7 7 0 0 1 14 0",
  Attendance: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h15M8 3v4m8-4v4m-7 8 2 2 4-4",
  Messages: "M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5Z",
  Notices: "M18 9a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7Zm-4 11a2 2 0 0 1-4 0",
  Settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7-3a7 7 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14 3h-4l-.5 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2L10 21h4l.5-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z",
};

function NavIcon({ label, className = "h-6 w-6" }: { label: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={NAV_ICONS[label] ?? NAV_ICONS.Home} />
    </svg>
  );
}

export function PortalNav() {
  const pathname = stripParentsPrefix(usePathname() ?? "/");
  const router = usePortalRouter();
  const [children, setChildren] = useState<PortalStudentDto[]>([]);
  const [unreadMessages, setUnreadMessages] = useState(0);
  const [unreadNotices, setUnreadNotices] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/portal/students")
      .then(async (res) => (res.ok ? ((await res.json()) as { data: PortalStudentDto[] }) : null))
      .then((body) => {
        if (!cancelled && body) setChildren(body.data);
      })
      .catch(() => undefined);
    fetch("/api/portal/messages")
      .then(async (res) => (res.ok ? ((await res.json()) as PortalMessageListDto) : null))
      .then((body) => {
        if (!cancelled && body) setUnreadMessages(body.unread);
      })
      .catch(() => undefined);
    fetch("/api/portal/announcements")
      .then(async (res) => (res.ok ? ((await res.json()) as AnnouncementFeedResponse) : null))
      .then((body) => {
        if (!cancelled && body) setUnreadNotices(body.unreadCount);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const currentChildId = childIdFromPath(pathname) ?? children[0]?.id ?? null;
  const currentChild = children.find((child) => child.id === currentChildId);
  const items: { href: string; label: string; badge?: number; active: boolean }[] = [
    { href: "/", label: "Home", active: pathname === "/" },
    ...(currentChildId
      ? [
          {
            href: `/students/${currentChildId}`,
            label: "Child",
            active:
              pathname === `/students/${currentChildId}` ||
              pathname.startsWith(`/students/${currentChildId}/results`) ||
              pathname.startsWith(`/students/${currentChildId}/timetable`),
          },
          {
            href: `/students/${currentChildId}/attendance`,
            label: "Attendance",
            active: pathname.startsWith(`/students/${currentChildId}/attendance`),
          },
        ]
      : []),
    {
      href: "/messages",
      label: "Messages",
      badge: unreadMessages,
      active: pathname.startsWith("/messages"),
    },
    {
      href: "/announcements",
      label: "Notices",
      badge: unreadNotices,
      active: pathname.startsWith("/announcements"),
    },
    { href: "/settings", label: "Settings", active: pathname.startsWith("/settings") },
  ];

  const linkClass = (active: boolean) =>
    [
      "flex min-h-11 items-center justify-center gap-2 rounded-full border px-4 py-2 text-sm font-semibold shadow-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active ? "border-emerald-800 bg-emerald-800 text-white" : "bg-card text-muted-foreground hover:text-foreground",
    ].join(" ");

  const badge = (count?: number) =>
    count && count > 0 ? (
      <span className="rounded-full bg-primary px-1.5 py-0.5 text-[11px] font-semibold leading-none text-primary-foreground">
        {count}
        <span className="sr-only"> unread</span>
      </span>
    ) : null;

  return (
    <>
      <div className={children.length > 1 ? "flex flex-wrap items-center gap-2" : "hidden flex-wrap items-center gap-2 sm:flex"}>
        <nav aria-label="Parent" className="hidden flex-wrap items-center gap-1 sm:flex">
          {items.map((item) => (
            <Link
              key={item.label}
              href={item.href}
              aria-current={item.active ? "page" : undefined}
              className={linkClass(item.active)}
            >
              <NavIcon label={item.label} className="h-5 w-5" />
              {item.label}
              {badge(item.badge)}
            </Link>
          ))}
        </nav>
        {children.length > 1 && currentChildId && (
          <label className="ml-auto flex min-w-0 max-w-full items-center gap-2 text-sm">
            <span className="text-muted-foreground">Child</span>
            <select
              aria-label="Switch child"
              title={currentChild ? `${currentChild.firstName} ${currentChild.lastName}` : undefined}
              className="min-h-11 min-w-0 max-w-[62vw] truncate rounded-md border border-input bg-background px-2 py-2 text-base font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
              value={currentChildId}
              onChange={(event) => router.push(switchChildPath(pathname, event.target.value))}
            >
              {children.map((child) => (
                <option key={child.id} value={child.id}>
                  {child.firstName} {child.lastName}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {/* Phone bottom bar — floating pill, icon + label, active item filled
          emerald. Pages add bottom padding so it never covers the last
          control. */}
      <nav
        aria-label="Parent"
        className="fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-40 rounded-full border bg-card/95 shadow-xl shadow-emerald-950/15 backdrop-blur sm:hidden"
      >
        <ul className="mx-auto flex w-full max-w-2xl items-stretch justify-between gap-1 p-1.5">
          {items.map((item) => (
            <li key={item.label} className="min-w-0 flex-1">
              <Link
                href={item.href}
                aria-current={item.active ? "page" : undefined}
                className={`relative flex min-h-14 w-full min-w-0 flex-col items-center justify-center gap-0.5 rounded-full px-0.5 py-1.5 text-[10px] font-semibold leading-tight transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  item.active ? "bg-emerald-800 text-white shadow-md" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <NavIcon label={item.label} />
                <span className="max-w-full truncate text-center" title={item.label}>{item.label}</span>
                {item.badge && item.badge > 0 ? (
                  <span className="absolute right-1 top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1 text-[11px] font-bold leading-none text-white">
                    {item.badge}
                    <span className="sr-only"> unread</span>
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </>
  );
}
