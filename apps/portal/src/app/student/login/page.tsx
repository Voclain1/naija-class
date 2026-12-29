"use client";

// Student sign-in on the school site (2026-12-21). Same credentials as
// the app: school code + admission number + the password the student
// chose from their invite. The school code arrives prefilled from the
// school site link (?school=) so a child only types admission number
// and password. Failure copy is deliberately unspecific — admission
// numbers are sequential and school codes public, so the API refuses
// to say which part was wrong and so does this page.

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";

function StudentLoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [schoolSlug, setSchoolSlug] = useState(params.get("school") ?? "");
  const [admissionNumber, setAdmissionNumber] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/student-session/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          schoolSlug: schoolSlug.trim().toLowerCase(),
          admissionNumber: admissionNumber.trim(),
          password,
        }),
      });
      if (!res.ok) {
        setError(
          res.status === 502
            ? "We couldn't reach SchoolKit. Please try again shortly."
            : res.status === 429
              ? "Too many tries. Please wait a little, then try again."
              : "That school code, admission number or password is not right.",
        );
        return;
      }
      router.replace("/student");
    } catch {
      setError("We couldn't reach SchoolKit. Please try again shortly.");
    } finally {
      setBusy(false);
    }
  }

  const field =
    "min-h-12 w-full rounded-2xl border border-input bg-background px-4 py-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-4 py-10">
      <section className="overflow-hidden rounded-[1.75rem] border bg-card shadow-lg shadow-emerald-950/10">
        <div className="bg-gradient-to-br from-[#0e7a55] via-[#0e5c43] to-[#083d2c] p-6 text-white">
          <p className="text-sm font-medium text-emerald-50/85">SchoolKit for students</p>
          <h1 className="mt-1 text-3xl font-bold tracking-tight">Welcome back</h1>
          <p className="mt-1.5 text-sm text-emerald-50/85">
            Sign in to see your profile and attendance.
          </p>
        </div>
        <form onSubmit={submit} className="flex flex-col gap-4 p-6">
          <label htmlFor="student-school-code" className="flex flex-col gap-1.5 text-sm font-medium">
            School code
            <input
              id="student-school-code"
              name="schoolCode"
              autoComplete="organization"
              className={field}
              value={schoolSlug}
              onChange={(e) => setSchoolSlug(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              required
              placeholder="e.g. demo-test"
            />
          </label>
          <label htmlFor="student-admission-number" className="flex flex-col gap-1.5 text-sm font-medium">
            Admission number
            <input
              id="student-admission-number"
              name="admissionNumber"
              autoComplete="username"
              className={field}
              value={admissionNumber}
              onChange={(e) => setAdmissionNumber(e.target.value)}
              autoCapitalize="characters"
              autoCorrect="off"
              required
              placeholder="The number your school gave you"
            />
          </label>
          <div className="flex flex-col gap-1.5 text-sm font-medium">
            <label htmlFor="student-password">Password</label>
            <span className="relative">
              <input
                id="student-password"
                name="password"
                className={`${field} pr-20`}
                type={show ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                onClick={() => setShow((v) => !v)}
                aria-pressed={show}
                aria-controls="student-password"
                className="absolute right-2 top-1/2 flex min-h-11 -translate-y-1/2 items-center rounded-full px-3 text-sm font-semibold text-emerald-800 hover:bg-emerald-700/10"
              >
                {show ? "Hide" : "Show"}
              </button>
            </span>
          </div>
          {error && (
            <p role="alert" className="rounded-2xl bg-destructive/10 px-4 py-3 text-sm font-medium text-destructive">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="min-h-12 rounded-full bg-emerald-800 px-5 py-3 text-base font-semibold text-white shadow-md transition hover:bg-emerald-700 disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {busy ? "Signing in…" : "Sign in"}
          </button>
          <p className="text-center text-sm text-muted-foreground">
            No password yet? Ask your parent or guardian to send you an invite
            from their SchoolKit account.
          </p>
        </form>
      </section>
    </main>
  );
}

export default function StudentLoginPage() {
  return (
    <Suspense>
      <StudentLoginForm />
    </Suspense>
  );
}
