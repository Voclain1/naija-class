"use client";

// Student home on the school site (2026-12-21): who you are, your class,
// and your attendance by term — read through the student-session proxy,
// which holds the token in an httpOnly cookie. No fees, no health: money
// and medical records stay with parents (Voclain, 2026-12-19).

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import type {
  StudentAttendanceResponse,
  StudentMeResponse,
} from "@school-kit/types";

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  // attendance null = that read failed; it is NOT "none marked".
  | { kind: "loaded"; me: StudentMeResponse; attendance: StudentAttendanceResponse | null };

export default function StudentHomePage() {
  const router = useRouter();
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [meRes, attendanceRes] = await Promise.all([
          fetch("/api/student-session/me"),
          fetch("/api/student-session/me/attendance"),
        ]);
        if (meRes.status === 401) {
          router.replace("/student/login");
          return;
        }
        if (!meRes.ok) throw new Error("me");
        const me = (await meRes.json()) as StudentMeResponse;
        const attendance = attendanceRes.ok
          ? ((await attendanceRes.json()) as StudentAttendanceResponse)
          : null;
        if (!cancelled) setState({ kind: "loaded", me, attendance });
      } catch {
        if (!cancelled)
          setState({
            kind: "error",
            message: "We couldn't load your page. Please try again shortly.",
          });
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [router]);

  async function signOut() {
    await fetch("/api/student-session/logout", { method: "POST" }).catch(() => undefined);
    // Keep the school code prefilled so the next sign-in on a shared
    // phone is admission number + password only.
    const slug = state.kind === "loaded" ? state.me.school.slug : "";
    router.replace(slug ? `/student/login?school=${encodeURIComponent(slug)}` : "/student/login");
  }

  if (state.kind === "loading") {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-2xl items-center justify-center px-4">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </main>
    );
  }
  if (state.kind === "error") {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-2xl items-center justify-center px-4">
        <p role="alert" className="text-sm text-destructive">{state.message}</p>
      </main>
    );
  }

  const { student, school } = state.me;
  const enrollment = student.currentEnrollment;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-2xl flex-col gap-5 px-4 pb-16 pt-6 sm:pt-10">
      <section className="relative overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#12936a] via-[#0e5c43] to-[#063626] p-6 text-white shadow-xl shadow-emerald-900/25 ring-1 ring-emerald-950/10 sm:p-7">
        <span aria-hidden className="pointer-events-none absolute -right-4 -top-14 h-44 w-44 rounded-full bg-white/10" />
        <span aria-hidden className="pointer-events-none absolute -bottom-20 right-16 h-40 w-40 rounded-full bg-amber-300/15" />
        <div className="relative flex items-center gap-4">
          <span aria-hidden className="flex h-16 w-16 shrink-0 items-center justify-center rounded-full bg-white/15 text-xl font-bold ring-4 ring-white/20">
            {student.firstName.charAt(0)}{student.lastName.charAt(0)}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium text-emerald-50/85">{school.name}</p>
            <h1 className="mt-0.5 break-words text-3xl font-bold tracking-tight">Hi, {student.firstName}</h1>
            <p className="mt-1 flex flex-wrap gap-1.5 text-xs font-medium">
              {enrollment ? <span className="rounded-full bg-white/15 px-2.5 py-1">{enrollment.classArm.name}</span> : null}
              <span className="rounded-full bg-white/15 px-2.5 py-1">Admission {student.admissionNumber}</span>
              <span className="rounded-full bg-emerald-300/25 px-2.5 py-1">Active</span>
            </p>
          </div>
        </div>
      </section>

      <section aria-label="Your attendance" className="rounded-[2rem] border border-emerald-950/5 bg-card p-5 shadow-lg shadow-emerald-950/5 sm:p-6">
        <h2 className="text-lg font-bold tracking-tight">Your attendance</h2>
        {state.attendance === null ? (
          <p role="alert" className="mt-2 text-sm text-destructive">
            We couldn&apos;t load your attendance just now. Please try again shortly.
          </p>
        ) : state.attendance.data.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No attendance has been marked for you yet this session.
          </p>
        ) : (
          <ul className="mt-4 flex flex-col gap-3">
            {state.attendance.data.map((term) => (
              <li
                key={term.termId}
                className="rounded-3xl bg-gradient-to-br from-emerald-700/[0.07] to-amber-500/[0.07] p-4 ring-1 ring-emerald-950/5"
              >
                <span>
                  <span className="block font-semibold">
                    {term.termName} · {term.academicYearLabel}
                  </span>
                  <span className="mt-0.5 block text-sm text-muted-foreground">
                    {term.presentCount} present · {term.lateCount} late ·{" "}
                    {term.absentCount} absent · {term.excusedCount} excused
                  </span>
                </span>
                <span className="flex items-center justify-between gap-4">
                  <span className="text-xs font-medium text-muted-foreground">Attendance rate</span>
                  <span className="shrink-0 rounded-full bg-emerald-800 px-3.5 py-2 text-sm font-bold text-white">
                    {(term.attendanceRate / 100).toFixed(1)}%
                  </span>
                </span>
                <span aria-hidden className="mt-3 block h-2 overflow-hidden rounded-full bg-emerald-900/10">
                  <span className="block h-full rounded-full bg-gradient-to-r from-emerald-600 to-amber-400" style={{ width: `${Math.min(100, Math.max(0, term.attendanceRate / 100))}%` }} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <button
        type="button"
        onClick={signOut}
        className="min-h-12 self-start rounded-full border bg-card px-5 py-3 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        Sign out
      </button>
    </main>
  );
}
