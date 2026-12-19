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

import { Appear, EmptyState, PageHeader, PageSkeleton } from "@school-kit/ui";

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
  const [family, setFamily] = useState<{ balanceKobo: number; due: string | null } | null>(null);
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
            const invoices: HomeInvoice[] =
              invoicesRes?.ok
                ? ((await invoicesRes.json()) as PortalInvoiceListResponse).data
                : [];
            const homeworkItems =
              homeworkRes?.ok
                ? ((await homeworkRes.json()) as HomeworkFeedResponse).data
                : null;
            return { student, invoices, homeworkItems };
          }),
        );
        if (cancelled) return;
        const allInvoices = perChild.flatMap((child) => child.invoices);
        setFamily({
          balanceKobo: familyBalanceKobo(allInvoices),
          due: nextDueDate(allInvoices),
        });
        setChildBalance(
          new Map(perChild.map((child) => [child.student.id, familyBalanceKobo(child.invoices)])),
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

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-4 pb-28 pt-6 sm:pb-10 sm:pt-10">
      <SchoolBanner />
      <PortalNav />
      {/* Sign out lives in the header of every authenticated surface (F-06) —
          PageHeader's actions slot, which wraps below the title on a narrow
          phone rather than crushing both onto one line. */}
      <PageHeader
        title="Your children"
        subtitle="Fees, attendance, homework and messages for your children, in one place."
        actions={<SignOutButton />}
      />
      {/* School-wide, not per child, so they sit above the list rather than
          inside any one child's page. Announcements carry the one number on
          this page that decays: an unread count a parent has not seen. */}
      {(family || homework || latestNotice || unreadMessages > 0) && (
        <section aria-label="Family summary" className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {family && (
            <div className="rounded-lg border bg-card p-4 shadow-sm">
              <h2 className="text-sm font-medium text-muted-foreground">Family balance</h2>
              <p className="mt-1 text-2xl font-semibold">{formatNaira(family.balanceKobo)}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {family.balanceKobo === 0
                  ? "Nothing outstanding. Thank you."
                  : (dueDateLabel(family.due, lagosTodayIso()) ?? "Across all your children.")}
              </p>
            </div>
          )}
          {homework && (
            <div className="rounded-lg border bg-card p-4 shadow-sm">
              <h2 className="text-sm font-medium text-muted-foreground">Homework</h2>
              <p className="mt-1 text-lg font-semibold">{homeworkDueLabel(homework.due, homework.overdue)}</p>
              <p className="mt-1 text-sm text-muted-foreground">Open a child below to see what is due.</p>
            </div>
          )}
          <Link href="/messages" aria-label="Open your messages" className="rounded-lg border bg-card p-4 shadow-sm hover:bg-accent">
            <h2 className="text-sm font-medium text-muted-foreground">Messages</h2>
            <p className="mt-1 text-lg font-semibold">
              {unreadMessages > 0 ? `${unreadMessages} unread` : "No unread messages"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">Private conversations with the school.</p>
          </Link>
          <Link href="/announcements" aria-label="Open notices from the school" className="rounded-lg border bg-card p-4 shadow-sm hover:bg-accent">
            <h2 className="text-sm font-medium text-muted-foreground">From the school</h2>
            <p className="mt-1 text-lg font-semibold">
              {unread > 0 ? `${unread} new` : "No new notices"}
            </p>
            {latestNotice && <p className="mt-1 break-words text-sm text-muted-foreground">Latest: {latestNotice}</p>}
          </Link>
        </section>
      )}
      <nav className="-mt-3 flex flex-wrap gap-x-4 gap-y-1" aria-label="More">
        <Link href="/calendar" className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline">
          School calendar →
        </Link>
        <Link href="/store" className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline">
          School store prices →
        </Link>
        <Link href="/settings" className="flex min-h-11 items-center text-sm font-medium text-primary hover:underline">
          Settings →
        </Link>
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
        // Appear wraps the LIST, not each child — D5 rules out staggered
        // entrances.
        <Appear>
          <ul className="flex flex-col gap-3">
            {state.students.map((student) => (
              <li key={student.id}>
                <Link
                  href={`/students/${student.id}`}
                  className="flex items-center justify-between gap-3 rounded-lg border bg-card p-4 shadow-sm transition-colors hover:bg-accent"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="break-words font-medium">
                      {student.firstName} {student.lastName}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {student.currentEnrollment
                        ? classLabel(student.currentEnrollment.classArm.classLevel.name, student.currentEnrollment.classArm.name)
                        : "Not enrolled this term"}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {attendanceTodayLabel(student.todayAttendance)}
                      {childBalance.has(student.id)
                        ? childBalance.get(student.id)! > 0
                          ? ` · Balance ${formatNaira(childBalance.get(student.id)!)}`
                          : " · No balance outstanding"
                        : ""}
                    </span>
                  </div>
                  <span aria-hidden className="shrink-0 text-muted-foreground">
                    →
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Appear>
      )}
      {/* D12 — the one contact path this product offers a family, and it is
          the school itself rather than any member of staff (D11). */}
      {callHref ? (
        <a
          href={callHref}
          className="flex min-h-11 items-center self-start rounded-md border border-input px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Call the school{callNumber ? `: ${callNumber}` : ""}
        </a>
      ) : null}
    </main>
  );
}
