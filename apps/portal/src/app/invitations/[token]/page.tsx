"use client";

// Phase 4 / Slice 2 — guardian portal accept-invitation page. New in this
// slice (no slice 1 stub existed for this route). Client component (not a
// server component) so it can both fetch the invitation on mount AND submit
// the accept form through the same same-origin proxy route — a server
// component fetching invitation details would still need a client island
// for the form, so this keeps everything in one file rather than splitting
// for no benefit at this size.

import { zodResolver } from "@hookform/resolvers/zod";
import Link from "@/components/portal-link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";

import {
  acceptGuardianInvitationSchema,
  type AcceptGuardianInvitationInput,
  type PublicGuardianInvitationDto,
  LEGAL_URLS,
} from "@school-kit/types";

type LoadState =
  | { kind: "loading" }
  | { kind: "loaded"; invitation: PublicGuardianInvitationDto }
  | { kind: "error"; message: string };

type SubmitState = { kind: "idle" } | { kind: "submitting" } | { kind: "success" } | { kind: "error"; message: string };

function errorMessageFrom(body: unknown, fallback: string): string {
  return body !== null && typeof body === "object" && "error" in body
    ? ((body as { error?: { message?: string } }).error?.message ?? fallback)
    : fallback;
}

export default function AcceptGuardianInvitationPage() {
  const { token } = useParams<{ token: string }>();
  const [loadState, setLoadState] = useState<LoadState>({ kind: "loading" });
  const [submitState, setSubmitState] = useState<SubmitState>({ kind: "idle" });
  const [showPassword, setShowPassword] = useState(false);

  const form = useForm<AcceptGuardianInvitationInput>({
    resolver: zodResolver(acceptGuardianInvitationSchema),
    defaultValues: { password: "", ndprConsent: false as unknown as true },
    mode: "onSubmit",
  });

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/portal/invitations/${token}`)
      .then(async (res) => {
        const body: unknown = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok) {
          setLoadState({
            kind: "error",
            message: errorMessageFrom(body, "This invitation link is not valid."),
          });
          return;
        }
        setLoadState({ kind: "loaded", invitation: body as PublicGuardianInvitationDto });
      })
      .catch(() => {
        if (!cancelled) {
          setLoadState({ kind: "error", message: "Could not reach the server. Try again in a moment." });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const onSubmit = form.handleSubmit(async (values) => {
    setSubmitState({ kind: "submitting" });
    try {
      const res = await fetch(`/api/portal/invitations/${token}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      const body: unknown = await res.json().catch(() => null);

      if (!res.ok) {
        setSubmitState({
          kind: "error",
          message: errorMessageFrom(body, "Something went wrong. Try again."),
        });
        return;
      }

      setSubmitState({ kind: "success" });
    } catch {
      setSubmitState({ kind: "error", message: "Could not reach the server. Try again in a moment." });
    }
  });

  if (loadState.kind === "loading") {
    return (
      <main className="sk-entry flex min-h-screen flex-col items-center justify-center px-4">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </main>
    );
  }

  if (loadState.kind === "error") {
    return (
      <main className="sk-entry flex min-h-screen flex-col items-center justify-center gap-4 px-4 text-center">
        <h1 className="text-xl font-semibold tracking-tight">Invitation not available</h1>
        <p className="text-sm text-muted-foreground">{loadState.message}</p>
        <Link href="/login" className="text-sm underline">
          Go to login
        </Link>
      </main>
    );
  }

  if (submitState.kind === "success") {
    return (
      <main className="sk-entry flex min-h-screen flex-col items-center justify-center gap-4 px-4 text-center">
        <h1 className="text-xl font-semibold tracking-tight">You&apos;re all set</h1>
        <p className="text-sm text-muted-foreground">
          Your portal account is ready.{" "}
          <Link href="/" className="underline">
            Continue
          </Link>
        </p>
      </main>
    );
  }

  const { invitation } = loadState;

  return (
    <main className="sk-entry flex min-h-screen flex-col items-center justify-center gap-8 px-4">
      <div className="flex flex-col items-center gap-1 text-center">
        <h1 className="text-2xl font-semibold tracking-tight">
          Join {invitation.schoolName} on SchoolKit
        </h1>
        <p className="text-sm text-muted-foreground">
          Hi {invitation.firstName}, {invitation.invitedByName} invited you to the parent portal.
        </p>
      </div>

      <form
        method="post"
        onSubmit={onSubmit}
        className="flex w-full max-w-sm flex-col gap-4 rounded-lg border bg-card p-6 shadow-sm"
        noValidate
      >
        <div className="flex flex-col gap-1">
          <label htmlFor="password" className="text-sm font-medium">
            Choose a password
          </label>
          <div className="relative">
            <input
              id="password"
              type={showPassword ? "text" : "password"}
              autoComplete="new-password"
              placeholder="••••••••"
              className="h-11 w-full rounded-md border border-input bg-background px-3 pr-16 text-base"
              aria-invalid={Boolean(form.formState.errors.password)}
              aria-describedby="password-rules"
              {...form.register("password")}
            />
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-pressed={showPassword}
              aria-controls="password"
              className="absolute right-2 top-1/2 min-h-11 -translate-y-1/2 rounded px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              {showPassword ? "Hide" : "Show"}
            </button>
          </div>
          {/* Rules up front, same wording as the reset page — a parent should
              not discover the policy by breaking it (parent QA 2026-12-19). */}
          <p id="password-rules" className="text-xs text-muted-foreground">
            At least 8 characters, with an uppercase letter, a lowercase letter, a number and a symbol.
          </p>
          {form.formState.errors.password && (
            <p className="text-sm text-destructive">{form.formState.errors.password.message}</p>
          )}
        </div>

        <div className="flex items-start gap-2">
          <input
            id="ndprConsent"
            type="checkbox"
            className="mt-1"
            {...form.register("ndprConsent")}
          />
          <label htmlFor="ndprConsent" className="text-sm text-muted-foreground">
            I have read the{" "}
            <a href={LEGAL_URLS.privacy} target="_blank" rel="noreferrer" className="font-medium text-primary underline">
              Privacy Policy
            </a>{" "}
            and I accept the{" "}
            <a href={LEGAL_URLS.terms} target="_blank" rel="noreferrer" className="font-medium text-primary underline">
              Terms of Service
            </a>
            . SchoolKit will use my details to give me the parents&apos; site for my school.
          </label>
        </div>
        {form.formState.errors.ndprConsent && (
          <p className="text-sm text-destructive">{form.formState.errors.ndprConsent.message}</p>
        )}

        {submitState.kind === "error" && (
          <p role="alert" className="text-sm text-destructive">
            {submitState.message}
          </p>
        )}

        <button
          type="submit"
          disabled={submitState.kind === "submitting"}
          className="h-10 rounded-md bg-primary text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitState.kind === "submitting" ? "Setting up…" : "Set password and continue"}
        </button>
      </form>
    </main>
  );
}
