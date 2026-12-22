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
  | { kind: "loaded"; me: StudentMeResponse; attendance: StudentAttendanceResponse };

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
          : { data: [] };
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
    router.replace("/student/login");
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
      <section className="overflow-hidden rounded-[1.75rem] bg-gradient-to-br from-[#0e7a55] via-[#0e5c43] to-[#083d2c] p-6 text-white shadow-lg shadow-emerald-900/20">
        <p className="text-sm font-medium text-emerald-50/85">{school.name}</p>
        <h1 className="mt-1 text-3xl font-bold tracking-tight">
          Hi, {student.firstName}
        </h1>
        <p className="mt-1.5 text-sm text-emerald-50/85">
          {enrollment
            ? `${enrollment.classArm.name} · Admission ${student.admissionNumber}`
            : `Admission ${student.admissionNumber}`}
        </p>
      </section>

      <section aria-label="Your attendance" className="rounded-[1.75rem] border bg-card p-5 shadow-sm sm:p-6">
        <h2 className="text-lg font-bold tracking-tight">Your attendance</h2>
        {state.attendance.data.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No attendance has been marked for you yet this session.
          </p>
        ) : (
          <ul className="mt-4 flex flex-col gap-3">
            {state.attendance.data.map((term) => (
              <li
                key={term.termId}
                className="flex items-center justify-between gap-4 rounded-3xl bg-emerald-700/5 p-4"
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
                <span className="shrink-0 rounded-full bg-emerald-800 px-3.5 py-2 text-sm font-bold text-white">
                  {(term.attendanceRate / 100).toFixed(1)}%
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
