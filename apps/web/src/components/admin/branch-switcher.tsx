"use client";

import { Building2, Check, Plus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import type { FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { switchLandingUrl } from "@/lib/auth/switch-navigation";
import { useAuth } from "@/lib/auth/use-auth";

// Branches: one administrator, more than one school. Each branch is its
// own school on SchoolKit — its own students, fees, staff and results —
// so nothing mixes up. This box names every school this person belongs
// to, ticks the one they are in, and switches to another after that
// school's own password (and 2FA code, when that school has it on).
// Replaces the section-switcher idea: sections inside one school could
// never separate names, fees totals or report cards the way two schools
// under one administrator do.
export function BranchSwitcher() {
  const { memberships, roles, supportAccess, switchSchool, loginWithChallenge } = useAuth();
  const [target, setTarget] = useState<{ schoolCode: string; schoolName: string } | null>(null);
  const [password, setPassword] = useState("");
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Support sessions are inside one school on purpose; never offer a switch.
  if (supportAccess || memberships.length === 0) return null;
  const isOwner = roles.some((r) => r.key === "owner");

  function reset() {
    setTarget(null);
    setPassword("");
    setChallengeToken(null);
    setCode("");
    setError(null);
    setBusy(false);
  }

  async function onSwitch(e: FormEvent) {
    e.preventDefault();
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await switchSchool(target.schoolCode, password);
      if (result.requiresTwoFactor) {
        setChallengeToken(result.challengeToken);
        setBusy(false);
      }
      // Completed switch reloads into the other school (auth-provider).
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : "That password did not match this school. Try again.",
      );
      setBusy(false);
    }
  }

  async function onChallenge(e: FormEvent) {
    e.preventDefault();
    if (!target || !challengeToken || busy) return;
    setBusy(true);
    setError(null);
    try {
      await loginWithChallenge({ challengeToken, code });
      window.location.replace(switchLandingUrl(target.schoolCode, window.location.href));
    } catch {
      setError("That code did not match. Try the newest code from your authenticator app.");
      setBusy(false);
    }
  }

  return (
    <div className="border-b border-border/80 px-5 py-4">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Building2 className="h-3.5 w-3.5" aria-hidden />
        Branches
      </p>
      <ul className="mt-2 space-y-1">
        {memberships.map((m) =>
          m.isCurrent ? (
            <li
              key={m.schoolId}
              className="flex items-center justify-between gap-2 rounded-md bg-muted px-2.5 py-2 text-sm font-semibold"
              aria-current="true"
            >
              <span className="min-w-0 truncate">{m.schoolName}</span>
              <Check className="h-4 w-4 shrink-0 text-emerald-700" aria-label="You are here" />
            </li>
          ) : (
            <li key={m.schoolId}>
              <button
                type="button"
                className="w-full truncate rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted"
                onClick={() => {
                  reset();
                  setTarget({ schoolCode: m.schoolCode, schoolName: m.schoolName });
                }}
              >
                {m.schoolName}
              </button>
            </li>
          ),
        )}
      </ul>

      {target && !challengeToken && (
        <form onSubmit={onSwitch} className="mt-3 space-y-2">
          <label htmlFor="branch-switch-password" className="block text-xs text-muted-foreground">
            Enter your password for {target.schoolName} to switch. You will leave this school.
          </label>
          <input
            id="branch-switch-password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm"
          />
          {error && (
            <p role="alert" className="text-xs text-red-700">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? "Switching…" : `Switch to ${target.schoolName}`}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={reset} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {target && challengeToken && (
        <form onSubmit={onChallenge} className="mt-3 space-y-2">
          <label htmlFor="branch-switch-code" className="block text-xs text-muted-foreground">
            Enter the 6-digit code for {target.schoolName}.
          </label>
          <input
            id="branch-switch-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm"
          />
          {error && (
            <p role="alert" className="text-xs text-red-700">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? "Switching…" : "Finish switching"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={reset} disabled={busy}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {isOwner && !target && (
        <Link
          href="/signup"
          className="mt-2 flex items-center gap-1.5 rounded-md px-2.5 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <Plus className="h-4 w-4" aria-hidden />
          Add another school
        </Link>
      )}
      {isOwner && memberships.length === 1 && !target && (
        <p className="px-2.5 text-xs text-muted-foreground">
          Running a second school or branch? Add it with this same email and switch between them
          here. Each school keeps its own students and fees.
        </p>
      )}
    </div>
  );
}
