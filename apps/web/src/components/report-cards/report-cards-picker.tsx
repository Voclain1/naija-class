"use client";

import { FileText, KeyRound } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ClassArmDto, TermDto } from "@school-kit/types";

import { PageHeader, PageSkeleton } from "@/components/layout/page-primitives";
import { PrerequisiteNotice } from "@/components/setup/prerequisite-notice";
import { listAcademicYears, listTerms } from "@/lib/academic-years/academic-years-api";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { listClassArms } from "@/lib/class-arms/class-arms-api";
import { getMyScope } from "@/lib/teacher/teacher-scope-api";
import { reportCardRoleFlags } from "@/lib/report-cards/report-card-roles";

interface ArmOption {
  id: string;
  name: string;
}

interface Loaded {
  terms: TermDto[]; // selectable terms (managers); single current term for form teachers
  arms: ArmOption[]; // arms the viewer may open
  canPickAnyTerm: boolean;
}

// The report-cards picker, shared between the admin route (/report-cards,
// owner/admin — any term + any arm) and the teacher route (/teacher/report-
// cards, a form teacher — current term + only their own arms). `basePath`
// is where each caller's [armId] board lives, so the same component works
// under either route group without hardcoding one.
//
// Owner/admin pick any term + any arm; a form teacher is scoped to the
// current term and ONLY the arms they are the form teacher of (the same
// Flag-B gate the gradebook uses). Selecting an arm opens its workflow
// board at `${basePath}/[armId]?termId=<term>`.
export function ReportCardsPicker({ basePath }: { basePath: string }) {
  const { roles } = useAuth();
  const isManager = useMemo(
    () => roles.some((r) => r.key === "owner" || r.key === "admin"),
    [roles],
  );
  // Oversight appointments, HOD and Exam Officer read any arm (API
  // assertCanReadArm); only a plain teacher is scoped to their own arms.
  const canReadWholeSchool = useMemo(
    () => reportCardRoleFlags(roles.map((r) => r.key)).canReadWholeSchool,
    [roles],
  );

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [termId, setTermId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (canReadWholeSchool) {
        const years = await listAcademicYears();
        const currentYear = years.find((y) => y.isCurrent) ?? years[0] ?? null;
        const terms = currentYear ? await listTerms(currentYear.id) : [];
        const arms = await listClassArms();
        const armOptions = arms
          .map((a: ClassArmDto) => ({ id: a.id, name: a.name }))
          .sort((a, b) => a.name.localeCompare(b.name));
        const currentTerm = terms.find((t) => t.isCurrent) ?? terms[0] ?? null;
        setLoaded({ terms, arms: armOptions, canPickAnyTerm: true });
        setTermId(currentTerm?.id ?? null);
      } else {
        const scope = await getMyScope();
        const arms = scope.classArms
          .filter((a) => scope.formTeacherArmIds.includes(a.id))
          .map((a) => ({ id: a.id, name: a.name }))
          .sort((a, b) => a.name.localeCompare(b.name));
        // Form teachers are current-term-only (same as the gradebook). Present
        // the current term as the single, non-switchable term.
        const terms: TermDto[] = scope.currentTerm
          ? [
              {
                id: scope.currentTerm.id,
                name: scope.currentTerm.name,
                academicYearId: "",
                sequence: scope.currentTerm.sequence,
                startDate: "",
                endDate: "",
                isCurrent: true,
                createdAt: "",
                updatedAt: "",
              },
            ]
          : [];
        setLoaded({ terms, arms, canPickAnyTerm: false });
        setTermId(scope.currentTerm?.id ?? null);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load report cards.");
    } finally {
      setLoading(false);
    }
  }, [canReadWholeSchool, isManager]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <PageHeader
        title="Report cards"
        subtitle="Pick a term and class to build, review, and generate report-card PDFs."
        actions={
          // Phase 8c / CP6b — result PIN cards, for classes released in PIN mode.
          isManager ? (
            <Link
              href="/report-cards/pins"
              className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm hover:bg-accent/40"
            >
              <KeyRound className="h-4 w-4" />
              Result PINs
            </Link>
          ) : undefined
        }
      />

      {/* Every class arm below is listed and openable whether or not anybody
          is in it — and a board for an empty class builds zero cards and says
          so only in a "0 students" result. This says it up front instead.
          Renders nothing for a teacher (the API is owner/admin) and nothing
          once students are enrolled. */}
      <PrerequisiteNotice
        stepKey="students"
        because="Add students before preparing report cards for your classes."
      />
      <PrerequisiteNotice
        stepKey="enrollments"
        because="These classes are empty, so a report card run here would produce nothing."
      />

      {loading ? (
        <PageSkeleton rows={4} />
      ) : error ? (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-4 text-sm text-destructive">
          {error}
        </div>
      ) : !loaded ? null : loaded.terms.length === 0 ? (
        <div className="rounded-md border border-amber-300/60 bg-amber-50 p-4 text-sm text-amber-800">
          No active term yet. Ask an administrator to set the current term before building report
          cards.
        </div>
      ) : (
        <>
          {/* Term selector — a real picker for managers, fixed for form teachers. */}
          {loaded.canPickAnyTerm ? (
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">Term</span>
              <select
                value={termId ?? ""}
                onChange={(e) => setTermId(e.target.value)}
                className="w-full max-w-xs rounded-md border bg-background px-3 py-2 text-sm"
              >
                {loaded.terms.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.isCurrent ? " (current)" : ""}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-sm text-muted-foreground">
              Term:{" "}
              <span className="font-medium text-foreground">
                {loaded.terms[0]?.name}
              </span>
            </p>
          )}

          {loaded.arms.length === 0 ? (
            <div className="rounded-md border border-dashed bg-muted/20 p-8 text-sm text-muted-foreground">
              <p className="font-medium text-foreground">
                {loaded.canPickAnyTerm ? "No classes set up yet." : "No classes assigned to you."}
              </p>
              <p className="mt-1">
                {isManager
                  ? "Create class arms under Academics before building report cards."
                  : loaded.canPickAnyTerm
                    ? "Ask an administrator to set up class arms before report cards can be built."
                    : "Report cards are available to the form teacher of a class. You are not currently a form teacher of any class."}
              </p>
              {isManager && <Link href="/settings/academic/class-arms" className="mt-3 inline-block font-medium text-primary underline">Set up classes</Link>}
            </div>
          ) : (
            <ul className="flex flex-col divide-y rounded-md border">
              {loaded.arms.map((arm) => (
                <li key={arm.id}>
                  <Link
                    href={`${basePath}/${arm.id}${termId ? `?termId=${termId}` : ""}`}
                    className="flex items-center justify-between px-4 py-3 text-sm transition-colors hover:bg-accent/40"
                    aria-disabled={!termId}
                  >
                    <span className="flex items-center gap-2">
                      <FileText className="h-4 w-4 text-muted-foreground" />
                      {arm.name}
                    </span>
                    <span className="text-xs text-muted-foreground">Open board →</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
