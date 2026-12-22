"use client";

import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { GradingSchemeDto } from "@school-kit/types";

import { AccessGate } from "@/components/auth/permission-gate";
import { SchemeEditor } from "@/components/settings/grading/scheme-editor";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { getGradingScheme } from "@/lib/grading/grading-api";

// /settings/grading — the component-weight scheme editor. Each school has
// exactly one scheme (seeded at signup); the grid edits its components, and
// Save bulk-replaces the whole set (weights must sum to 100, re-checked
// server-side).
function GradingSchemePageInner() {
  const { permissions } = useAuth();
  const canUpdate = hasPermission(permissions, "grading-scheme.update");
  const [scheme, setScheme] = useState<GradingSchemeDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setScheme(await getGradingScheme());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load the grading scheme.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex w-full flex-col gap-8">
      <header className="flex flex-col gap-2">
        <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">Grading scheme</h1>
        <p className="text-sm text-muted-foreground">
          {canUpdate
            ? "Define how each subject's term score is split across continuous assessment and exams. Weights must total exactly 100. This scheme applies to every subject in your school."
            : "How each subject's term score is split across continuous assessment and exams. Your role can view this scheme; changing it is for the owner, administrators, Principal, Head Teacher and Exam Officer."}
        </p>
      </header>

      {loading ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </div>
      ) : scheme ? (
        // Remount when the persisted scheme identity changes so the form's
        // defaultValues re-seed from fresh server state.
        <SchemeEditor key={scheme.updatedAt.toString()} scheme={scheme} readOnly={!canUpdate} />
      ) : null}
    </div>
  );
}

// Roles QA (2026-12-20): HOD/deputies hold grading-scheme.read (review
// only) and Exam Officer holds update; roles with neither met the full
// editor shell by direct URL. Gate on read, render read-only without
// update — the API remains the authority on Save.
export default function GradingSchemePage() {
  const { permissions } = useAuth();
  return (
    <AccessGate
      allowed={hasPermission(permissions, "grading-scheme.read")}
      title="Grading scheme"
      explanation="Your role cannot view the grading scheme. Ask the school owner or an administrator."
    >
      <GradingSchemePageInner />
    </AccessGate>
  );
}
