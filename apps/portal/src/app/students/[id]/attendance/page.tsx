"use client";

// Parent attendance (2026-12-19 portal audit, PR1): attendance was absent
// from the parent portal everywhere, although the register and today's mark
// already existed. This page reads GET /portal/students/:id/attendance —
// the guardian's own child only, date + status only (no staff notes).
//
// Wording rule: a day with no mark is not an absence. The register may not
// have been taken, or school may not have held that day, so the page says
// "not marked yet" and never invents an absence.

import Link from "@/components/portal-link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";

import type { PortalStudentDto } from "@school-kit/types";

import { Appear, EmptyState, PageHeader, PageSkeleton } from "@school-kit/ui";

import { PortalNav } from "@/components/portal-nav";
import { SchoolBanner } from "@/components/school-banner";
import { SignOutButton } from "@/components/sign-out-button";
import {
  attendanceStatusLabel,
  attendanceTodayLabel,
} from "@/lib/parent-home";
import { portalJson } from "@/lib/portal-api";
import { usePortalRouter } from "@/lib/portal-router";

export interface PortalAttendanceResponse {
  today: string | null;
  records: { date: string; status: string }[];
  summary: {
    markedDays: number;
    present: number;
    late: number;
    absent: number;
    excused: number;
  };
}

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "loaded"; student: PortalStudentDto; attendance: PortalAttendanceResponse };

function formatDay(iso: string): string {
  return new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-NG", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

export default function AttendancePage() {
  const params = useParams<{ id: string }>();
  const router = usePortalRouter();
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    const id = encodeURIComponent(params.id);
    Promise.all([
      portalJson<PortalStudentDto>(`/students/${id}`, {}, (url) => router.replace(url)),
      portalJson<PortalAttendanceResponse>(`/students/${id}/attendance`, {}, (url) =>
        router.replace(url),
      ),
    ]).then(([student, attendance]) => {
      if (cancelled) return;
      if (student.ok && attendance.ok) {
        setState({ kind: "loaded", student: student.body, attendance: attendance.body });
      } else if (
        (!student.ok && student.redirected) ||
        (!attendance.ok && attendance.redirected)
      ) {
        setState({ kind: "loading" });
      } else {
        setState({
          kind: "error",
          message: "We couldn't load attendance. Try again in a moment.",
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [params.id, router]);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-6 px-4 pb-28 pt-6 sm:pb-10 sm:pt-10">
      <SchoolBanner />
      <PortalNav />
      <div className="flex flex-col gap-2">
        <Link
          href={`/students/${params.id}`}
          className="flex min-h-11 items-center self-start text-sm font-medium text-muted-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          ← Back to child
        </Link>
        <PageHeader
          title="Attendance"
          subtitle={
            state.kind === "loaded"
              ? `${state.student.firstName} ${state.student.lastName} · the school register, as marked by the class teacher.`
              : "The school register, as marked by the class teacher."
          }
          actions={<SignOutButton />}
        />
      </div>

      {state.kind === "loading" && <PageSkeleton rows={3} />}
      {state.kind === "error" && (
        <p role="alert" className="text-sm text-destructive">
          {state.message}
        </p>
      )}
      {state.kind === "loaded" && (
        <Appear className="flex flex-col gap-6">
          <section className="rounded-lg border bg-card p-4 shadow-sm">
            <h2 className="text-lg font-semibold tracking-tight">Today</h2>
            <p className="mt-1 text-sm">{attendanceTodayLabel(state.attendance.today)}</p>
            {!state.attendance.today && (
              <p className="mt-1 text-sm text-muted-foreground">
                That does not mean your child is absent — the register may not
                have been taken yet.
              </p>
            )}
          </section>

          {state.attendance.records.length === 0 ? (
            <EmptyState
              title="No attendance marked yet."
              body="When the school starts marking the register for your child, each day will appear here."
            />
          ) : (
            <>
              <section
                aria-label="Attendance summary"
                className="grid grid-cols-2 gap-3 sm:grid-cols-4"
              >
                {(
                  [
                    ["Present", state.attendance.summary.present],
                    ["Late", state.attendance.summary.late],
                    ["Absent", state.attendance.summary.absent],
                    ["Excused", state.attendance.summary.excused],
                  ] as const
                ).map(([label, count]) => (
                  <div key={label} className="rounded-lg border bg-card p-4 text-center shadow-sm">
                    <p className="text-2xl font-semibold">{count}</p>
                    <p className="text-sm text-muted-foreground">{label}</p>
                  </div>
                ))}
              </section>
              <p className="-mt-3 text-xs text-muted-foreground">
                Counts cover the last {state.attendance.summary.markedDays} marked
                {state.attendance.summary.markedDays === 1 ? " day" : " days"}.
              </p>
              <section className="flex flex-col gap-3">
                <h2 className="text-lg font-semibold tracking-tight">Recent days</h2>
                <ul className="flex flex-col gap-2">
                  {state.attendance.records.map((record) => (
                    <li
                      key={record.date}
                      className="flex items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3 text-sm shadow-sm"
                    >
                      <span className="min-w-0">{formatDay(record.date)}</span>
                      <span className="shrink-0 font-medium">
                        {attendanceStatusLabel(record.status)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}
          <p className="text-sm text-muted-foreground">
            Think a mark is wrong?{" "}
            <Link href="/messages/new" className="inline-flex min-h-11 items-center font-medium text-primary hover:underline">
              Message the school
            </Link>{" "}
            and mention the date.
          </p>
        </Appear>
      )}
    </main>
  );
}
