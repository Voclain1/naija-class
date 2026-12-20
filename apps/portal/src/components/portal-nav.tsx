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
      "flex min-h-11 items-center justify-center gap-1.5 rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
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
      {/* Phone bottom bar. Pages add bottom padding (pb-24 sm:pb-10) so the
          bar never covers the last control. */}
      <nav
        aria-label="Parent"
        className="fixed inset-x-0 bottom-0 z-40 border-t bg-card/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden"
      >
        <ul className="mx-auto flex max-w-2xl items-stretch justify-between px-1">
          {items.map((item) => (
            <li key={item.label} className="min-w-0 flex-1">
              <Link
                href={item.href}
                aria-current={item.active ? "page" : undefined}
                className={`${linkClass(item.active).replace("px-3","px-0.5")} relative min-h-14 w-full min-w-0 flex-col gap-0.5 text-[11px] leading-tight`}
              >
                <span className="max-w-full truncate text-center" title={item.label}>{item.label}</span>
                {item.badge && item.badge > 0 ? (
                  <span className="absolute right-1 top-1 rounded-full bg-primary px-1.5 py-0.5 text-[11px] font-semibold leading-none text-primary-foreground">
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
