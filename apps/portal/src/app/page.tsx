"use client";

// Phase 4 / Slice 4 — replaces slice 2's "You're signed in" placeholder.
// That version only checked the sk_portal_session cookie's PRESENCE
// server-side (see its own removed comment) because no protected endpoint
// existed yet to actually validate it. This version fetches
// GET /api/portal/students on mount — a 401 means the session is missing/
// invalid/expired, so it redirects to /login there, which is the real
// validity check the slice 2 code deferred to "slice 4's parent view."

import Link from "@/components/portal-link";
import { useEffect, useState } from "react";

import { callSchoolHref, type AnnouncementFeedResponse, type HomeworkFeedResponse, type PortalInvoiceListResponse, type PortalMessageListDto, type PortalStudentDto, type SchoolContactResponse } from "@school-kit/types";

import {
  buildLoginUrl,
  errorCodeFromBody,
  reasonFromErrorCode,
} from "@/lib/session-end";

import { Appear, EmptyState, PageSkeleton } from "@school-kit/ui";

import { SignOutButton } from "@/components/sign-out-button";
import { PortalNav } from "@/components/portal-nav";
import {
  attendanceTodayLabel,
  dueDateLabel,
  familyBalanceKobo,
  formatNaira,
  homeworkDueLabel,
  lagosTodayIso,
  nextDueDate,
  type HomeInvoice,
} from "@/lib/parent-home";
import { SchoolBanner } from "@/components/school-banner";
import { usePortalRouter } from "@/lib/portal-router";

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; students: PortalStudentDto[] };

// "Primary 3" + "Primary 3A" read as "Primary 3 Primary 3A" (parent QA
// 2026-12-19). When the arm name already starts with the level name, the
// arm alone says it all.
function classLabel(levelName: string, armName: string): string {
  return armName.toLowerCase().startsWith(levelName.toLowerCase()) ? armName : `${levelName} ${armName}`;
}


// Inline stroke icons (no icon dependency in the portal bundle). One 24px
// grid, currentColor, so quick actions and nav share one visual language.
const ICON_PATHS: Record<string, string> = {
  wallet: "M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2M3 7v10a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H5a2 2 0 0 1-2-2Zm13 6h.01",
  calendarCheck: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h15M8 3v4m8-4v4m-7 8 2 2 4-4",
  book: "M5 4a2 2 0 0 1 2-2h13v18H7a2 2 0 0 0-2 2V4Zm0 16a2 2 0 0 1 2-2h13",
  award: "M12 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12Zm-3.5 2L7 22l5-3 5 3-1.5-5",
  message: "M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5Z",
  bell: "M18 9a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7Zm-4 11a2 2 0 0 1-4 0",
  calendar: "M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm0 4h15M8 3v4m8-4v4",
  store: "M4 7l1.5-3h13L20 7M4 7v13h16V7M4 7h16M9 20v-6h6v6",
  phone: "M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z",
  chevron: "m9 6 6 6-6 6",
};

function Icon({ name, className = "h-6 w-6" }: { name: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

export default function DashboardPage() {
  const router = usePortalRouter();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  // The unread count next to the announcements link. Fetched separately and
  // deliberately silent on failure: the children list is what this page is
  // for, and a school message nobody can count is still readable one tap
  // away. A failure shows no badge rather than a zero, which would be a lie.
  const [unread, setUnread] = useState(0);
  const [unreadMessages, setUnreadMessages] = useState(0);
  // Same treatment as the unread count: fetched on its own, silent on failure,
  // and no button at all when the school has set no number (D12).
  const [callHref, setCallHref] = useState<string | null>(null);
  const [callNumber, setCallNumber] = useState<string | null>(null);
  // Home summary (2026-12-19 audit): family balance + next due date,
  // homework due, latest notice. Each degrades silently on its own — a
  // failed summary read must never hide the children list, and shows
  // nothing rather than a made-up zero.
  // null = still loading; "unavailable" = an invoice read failed, so no
  // balance figure may be shown (a partial sum, or ₦0, would be a lie).
  const [family, setFamily] = useState<
    { balanceKobo: number; due: string | null } | "unavailable" | null
  >(null);
  const [childBalance, setChildBalance] = useState<Map<string, number>>(new Map());
  const [homework, setHomework] = useState<{ due: number; overdue: number } | null>(null);
  const [latestNotice, setLatestNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch("/api/portal/students");
        const body: unknown = await res.json().catch(() => null);
        if (res.status === 401) {
          // Say WHY, and remember where they were (F-10). This used to be a
          // bare replace("/login") — indistinguishable from pressing Sign
          // out, and it discarded the page.
          //
          // Blank first: see the note in students/[id]/page.tsx. A redirect
          // is not instant, and this list names every one of a parent's
          // children.
          if (!cancelled) setState({ kind: "loading" });
          router.replace(
            buildLoginUrl({
              reason: reasonFromErrorCode(errorCodeFromBody(body)),
              next: `${window.location.pathname}${window.location.search}`,
            }),
          );
          return;
        }
        if (!res.ok) {
          const message =
            body !== null && typeof body === "object" && "error" in body
              ? ((body as { error?: { message?: string } }).error?.message ??
                  "Something went wrong. Try again.")
              : "Could not reach the server. Try again in a moment.";
          if (!cancelled) setState({ kind: "error", message });
          return;
        }
        const students = (body as { data: PortalStudentDto[] }).data;
        if (!cancelled) setState({ kind: "loaded", students });
        void loadSummary(students);
      } catch {
        if (!cancelled) {
          setState({
            kind: "error",
            message: "Could not reach the server. Try again in a moment.",
          });
        }
      }
    }

    async function loadUnread() {
      try {
        const res = await fetch("/api/portal/announcements");
        if (!res.ok) return;
        const body = (await res.json()) as AnnouncementFeedResponse;
        if (!cancelled) {
          setUnread(body.unreadCount);
          setLatestNotice(body.data[0]?.title ?? null);
        }
      } catch {
        // Silent by design — see the note on `unread` above.
      }
    }

    async function loadMessages() {
      try {
        const res = await fetch("/api/portal/messages");
        if (!res.ok) return;
        const body = (await res.json()) as PortalMessageListDto;
        if (!cancelled) setUnreadMessages(body.unread);
      } catch {
        // Silent, like the announcements count.
      }
    }

    async function loadSchool() {
      try {
        const res = await fetch("/api/portal/school");
        if (!res.ok) return;
        const body = (await res.json()) as SchoolContactResponse;
        if (!cancelled) {
          setCallHref(callSchoolHref(body.phone));
          setCallNumber(body.phone?.trim() ? body.phone.trim() : null);
        }
      } catch {
        // Silent by design — see the note on callHref above.
      }
    }

    async function loadSummary(students: PortalStudentDto[]) {
      try {
        const perChild = await Promise.all(
          students.map(async (student) => {
            const id = encodeURIComponent(student.id);
            const [invoicesRes, homeworkRes] = await Promise.all([
              fetch(`/api/portal/students/${id}/invoices`).catch(() => null),
              fetch(`/api/portal/students/${id}/homework`).catch(() => null),
            ]);
            // null on failure, like homeworkItems below: a failed invoice
            // read is NOT an empty list. Treating it as [] rendered
            // "₦0 / Nothing outstanding" for a family that may owe fees.
            const invoices: HomeInvoice[] | null =
              invoicesRes?.ok
                ? ((await invoicesRes.json()) as PortalInvoiceListResponse).data
                : null;
            const homeworkItems =
              homeworkRes?.ok
                ? ((await homeworkRes.json()) as HomeworkFeedResponse).data
                : null;
            return { student, invoices, homeworkItems };
          }),
        );
        if (cancelled) return;
        // Family total only when EVERY child's invoices loaded; a child
        // whose read failed gets no balance chip either.
        if (perChild.every((child) => child.invoices !== null)) {
          const allInvoices = perChild.flatMap((child) => child.invoices ?? []);
          setFamily({
            balanceKobo: familyBalanceKobo(allInvoices),
            due: nextDueDate(allInvoices),
          });
        } else {
          setFamily("unavailable");
        }
        setChildBalance(
          new Map(
            perChild.flatMap((child) =>
              child.invoices !== null
                ? [[child.student.id, familyBalanceKobo(child.invoices)] as const]
                : [],
            ),
          ),
        );
        const feeds = perChild.flatMap((child) => child.homeworkItems ?? []);
        if (perChild.some((child) => child.homeworkItems !== null)) {
          setHomework({ due: feeds.length, overdue: feeds.filter((h) => h.overdue).length });
        }
      } catch {
        // Silent by design, like the unread counts above.
      }
    }

    void load();
    void loadUnread();
    void loadMessages();
    void loadSchool();
    return () => {
      cancelled = true;
    };
  }, [router]);

  const firstChild = state.kind === "loaded" ? state.students[0] : undefined;
  const quickActions: { label: string; icon: string; href: string; badge?: number; tint: string }[] = [
    ...(firstChild
      ? [
          { label: "Fees", icon: "wallet", href: `/students/${firstChild.id}` , tint: "bg-emerald-700/10 text-emerald-800 group-hover:bg-emerald-700" },
          { label: "Attendance", icon: "calendarCheck", href: `/students/${firstChild.id}/attendance` , tint: "bg-teal-600/10 text-teal-800 group-hover:bg-teal-700" },
          { label: "Homework", icon: "book", href: `/students/${firstChild.id}` , tint: "bg-amber-500/15 text-amber-800 group-hover:bg-amber-500" },
          { label: "Results", icon: "award", href: `/students/${firstChild.id}/results` , tint: "bg-violet-600/10 text-violet-800 group-hover:bg-violet-700" },
        ]
      : []),
    { label: "Messages", icon: "message", href: "/messages", badge: unreadMessages , tint: "bg-sky-600/10 text-sky-800 group-hover:bg-sky-700" },
    { label: "Notices", icon: "bell", href: "/announcements", badge: unread , tint: "bg-rose-600/10 text-rose-800 group-hover:bg-rose-600" },
    { label: "Calendar", icon: "calendar", href: "/calendar" , tint: "bg-indigo-600/10 text-indigo-800 group-hover:bg-indigo-700" },
    { label: "Store", icon: "store", href: "/store" , tint: "bg-orange-600/10 text-orange-800 group-hover:bg-orange-600" },
  ];

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-5 px-4 pb-32 pt-6 sm:pb-12 sm:pt-10">
      <SchoolBanner />
      <PortalNav />
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[1.7rem] font-bold leading-tight tracking-tight">Your children</h1>
          <p className="text-sm text-muted-foreground">Fees, attendance, homework and messages in one place.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/whats-new" className="flex min-h-11 items-center rounded-full border bg-card px-3 py-2 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-4">
            What&apos;s new
          </Link>
          <Link href="/settings" className="flex min-h-11 items-center rounded-full border bg-card px-3 py-2 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-4">
            Settings →
          </Link>
          <SignOutButton />
        </div>
      </header>

      {/* Balance hero — the one number a parent opens this page for, given
          the full-width emerald card treatment (OPay-inspired, SchoolKit
          tokens). Silent until the summary loads: no made-up zero. */}
      {family ? (
        <section aria-label="Family balance" className="relative overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#12936a] via-[#0e5c43] to-[#063626] p-5 text-white shadow-xl shadow-emerald-900/25 ring-1 ring-emerald-950/10 sm:p-7">
          <span aria-hidden className="pointer-events-none absolute -right-10 -top-14 h-44 w-44 rounded-full bg-white/10" />
          <span aria-hidden className="pointer-events-none absolute -bottom-20 right-16 h-40 w-40 rounded-full bg-amber-300/15" />
          <div className="relative flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-sm font-medium text-emerald-50/90">
                <Icon name="wallet" className="h-4 w-4" /> Family balance
              </p>
              {family === "unavailable" ? (
                <>
                  <p className="mt-2 break-words text-3xl font-bold tracking-tight sm:text-4xl">Balance unavailable</p>
                  <p className="mt-1.5 text-sm text-emerald-50/85">
                    We couldn&apos;t load your fees just now. Open a child below to check, or try again shortly.
                  </p>
                </>
              ) : (
                <>
                  <p className="mt-2 break-words text-3xl font-bold tracking-tight sm:text-4xl">{formatNaira(family.balanceKobo)}</p>
                  <p className="mt-1.5 text-sm text-emerald-50/85">
                    {family.balanceKobo === 0
                      ? "Nothing outstanding. Thank you."
                      : (dueDateLabel(family.due, lagosTodayIso()) ?? "Across all your children.")}
                  </p>
                </>
              )}
            </div>
            {firstChild && family !== "unavailable" && family.balanceKobo > 0 ? (
              <Link href={`/students/${firstChild.id}`} className="shrink-0 rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-emerald-900 shadow-sm transition hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
                View fees
              </Link>
            ) : null}
          </div>
          {(homework || latestNotice) && (
            <div className="relative mt-5 flex flex-wrap gap-2 text-sm">
              {homework && (
                <span className="rounded-full bg-white/15 px-3 py-1.5 font-medium backdrop-blur">
                  Homework: {homeworkDueLabel(homework.due, homework.overdue)}
                </span>
              )}
              {latestNotice && (
                <Link href="/announcements" className="max-w-full truncate rounded-full bg-white/15 px-3 py-1.5 font-medium backdrop-blur hover:bg-white/25">
                  Latest notice: {latestNotice}
                </Link>
              )}
            </div>
          )}
        </section>
      ) : null}

      {/* Quick actions — one clean card, circular icon buttons, the eight
          things parents actually come for. */}
      <nav aria-label="Quick actions" className="rounded-[2rem] border border-emerald-950/5 bg-card p-4 shadow-lg shadow-emerald-950/5 sm:p-6">
        <ul className="grid grid-cols-4 gap-x-2 gap-y-5">
          {quickActions.map((action) => (
            <li key={action.label}>
              <Link href={action.href} aria-label={`Quick action: ${action.label}`} className="group relative flex min-h-11 flex-col items-center gap-2 rounded-2xl px-1 py-1 text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className={`relative flex h-14 w-14 items-center justify-center rounded-[1.25rem] shadow-inner transition group-hover:text-white ${action.tint}`}>
                  <Icon name={action.icon} />
                  {action.badge && action.badge > 0 ? (
                    <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1 text-[11px] font-bold leading-none text-white">
                      {action.badge}
                      <span className="sr-only"> unread</span>
                    </span>
                  ) : null}
                </span>
                <span className="max-w-full break-words text-center text-xs font-medium leading-tight">{action.label}</span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {state.kind === "loading" && <PageSkeleton rows={2} />}

      {state.kind === "error" && (
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      )}

      {state.kind === "loaded" && state.students.length === 0 && (
        <EmptyState
          title="No children are linked to your account yet."
          body="Contact the school if this doesn't look right."
        />
      )}

      {state.kind === "loaded" && state.students.length > 0 && (
        <Appear>
          <ul className="flex flex-col gap-3">
            {state.students.map((student) => (
              <li key={student.id}>
                <Link
                  href={`/students/${student.id}`}
                  className="flex items-center gap-4 rounded-[1.75rem] border border-emerald-950/5 bg-card p-4 shadow-lg shadow-emerald-950/5 transition hover:-translate-y-0.5 hover:shadow-xl hover:shadow-emerald-950/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-5"
                >
                  <span aria-hidden className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-emerald-500 to-emerald-800 text-lg font-bold text-white ring-4 ring-emerald-700/10">
                    {student.firstName.charAt(0)}
                    {student.lastName.charAt(0)}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="break-words text-base font-semibold">
                      {student.firstName} {student.lastName}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {student.currentEnrollment
                        ? classLabel(student.currentEnrollment.classArm.classLevel.name, student.currentEnrollment.classArm.name)
                        : "Not enrolled this term"}
                    </span>
                    <span className="flex flex-wrap gap-1.5 pt-0.5">
                      <span className="rounded-full bg-emerald-700/10 px-2.5 py-1 text-xs font-medium text-emerald-900">
                        {attendanceTodayLabel(student.todayAttendance)}
                      </span>
                      {childBalance.has(student.id) ? (
                        <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-900">
                          {childBalance.get(student.id)! > 0
                            ? `Balance ${formatNaira(childBalance.get(student.id)!)}`
                            : "No balance outstanding"}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  <span aria-hidden className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-700/10 text-emerald-800"><Icon name="chevron" className="h-5 w-5" /></span>
                </Link>
              </li>
            ))}
          </ul>
        </Appear>
      )}
      {callHref ? (
        <a
          href={callHref}
          className="flex min-h-12 items-center justify-center gap-2 rounded-full border bg-card px-5 py-3 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Icon name="phone" className="h-5 w-5 text-emerald-800" />
          Call the school{callNumber ? `: ${callNumber}` : ""}
        </a>
      ) : null}
    </main>
  );
}
