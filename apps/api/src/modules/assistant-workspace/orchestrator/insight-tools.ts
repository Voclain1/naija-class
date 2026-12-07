import { z } from "zod";
import { orchestratorToolSpec } from "@school-kit/ai";
import type { AcademicReportDto, AdminDashboardDto, AttendanceReportDto, AssistantInsightKind, CbtResultsDto, CbtSittingSummaryDto } from "@school-kit/types";

import type { AuthContext } from "../../../common/auth/auth-context.js";
import type { ReadToolDefinition } from "../../../common/ai/tools/tool-registry.js";
import { academicSummary, attendanceSummary, examStatus, financeSummary, type GroupSizes } from "./insight-summaries.js";
import { resolveTerm, termLabel, type SchoolStructure } from "./resolve.js";

// ---------------------------------------------------------------------------
// Read-only school summaries for the SchoolKit Assistant (docs/modules/
// assistant-insights.md): finance, debtors, attendance, academic performance
// and exam status. Every tool:
//   - is gated by the SAME permission as the screen it summarises, re-read on
//     every call by the ToolRegistry, and the service it calls applies its own
//     role and teacher-scope checks as well (an admin-only report stays
//     admin-only; exam status keeps a teacher to their own classes and
//     subjects);
//   - reads through the existing report/dashboard/exam services, never the
//     database directly, so tenant isolation is those services' own;
//   - returns the model labels, counts and whole-number percentages, NEVER a
//     name, id, contact or money amount (see insight-summaries.ts);
//   - has effect "read", writes nothing, sends nothing, approves nothing.
// It also emits an `insight` action so the PERSON sees the full figures in a
// card the browser fills from its own endpoints.
// ---------------------------------------------------------------------------

export interface InsightDeps {
  dashboard(auth: AuthContext, termId: string): Promise<AdminDashboardDto>;
  attendanceReport(auth: AuthContext, termId: string): Promise<AttendanceReportDto>;
  academicReport(auth: AuthContext, termId: string): Promise<AcademicReportDto>;
  /** Students enrolled per level and class this term. Only ever used to leave small groups out. */
  groupSizes(auth: AuthContext, termId: string): Promise<GroupSizes>;
  /** Exams the caller may see (teacher scope applied by the exam service), newest first, drafts left out. */
  recentExams(auth: AuthContext): Promise<Array<{ summary: CbtSittingSummaryDto; results: CbtResultsDto | null }>>;
}

const LABEL = z.string().trim().min(1).max(40);
const termArgs = z.object({ term: LABEL.optional() }).strict();
const noArgs = z.object({}).strict();

type Def = ReadToolDefinition<z.AnyZodObject>;

export function insightTools(deps: InsightDeps, structure: SchoolStructure, show: (insight: AssistantInsightKind, termId: string | null) => void): Def[] {
  const withTerm = async <T extends Record<string, unknown>>(
    asked: string | undefined,
    kind: AssistantInsightKind,
    load: (termId: string) => Promise<T>,
  ): Promise<Record<string, unknown>> => {
    const term = resolveTerm(structure, asked ?? "current");
    if (!term.ok) return { status: "needs_clarification", term: { problem: term.problem, options: term.options }, note: "Ask the person one short question. Do not guess." };
    const data = await load(term.term.id);
    show(kind, term.term.id);
    return { status: "ok", term: termLabel(term.term), ...data, note: "The full figures are shown to the person in a card; you only have these counts and percentages. Do not invent amounts or names." };
  };

  const finance: ReadToolDefinition<typeof termArgs> = {
    name: "finance_summary",
    ...orchestratorToolSpec("finance_summary"),
    access: { kind: "permissions", permissions: ["dashboard.read", "finance.dashboard.read"] },
    effect: "read",
    args: termArgs,
    outputFields: ["status", "term", "collectionPercent", "debtorCount", "lowestCollectingClasses", "privacy", "note"],
    conformanceCalls: [{}, { term: "current" }],
    run: ({ authCtx }, a) => withTerm(a.term, "finance", async (id) => {
      const { collectionPercent, debtorCount, lowestCollectingClasses, note: privacy } = financeSummary(await deps.dashboard(authCtx, id), await deps.groupSizes(authCtx, id));
      return { collectionPercent, debtorCount, lowestCollectingClasses, privacy };
    }),
  };

  const debtors: ReadToolDefinition<typeof termArgs> = {
    name: "debtor_summary",
    ...orchestratorToolSpec("debtor_summary"),
    access: { kind: "permissions", permissions: ["finance.debtors.read", "dashboard.read"] },
    effect: "read",
    args: termArgs,
    outputFields: ["status", "term", "debtorCount", "lowestCollectingClasses", "privacy", "note"],
    conformanceCalls: [{}],
    run: ({ authCtx }, a) => withTerm(a.term, "debtors", async (id) => {
      const { debtorCount, lowestCollectingClasses, note: privacy } = financeSummary(await deps.dashboard(authCtx, id), await deps.groupSizes(authCtx, id));
      return { debtorCount, lowestCollectingClasses, privacy };
    }),
  };

  const attendance: ReadToolDefinition<typeof termArgs> = {
    name: "attendance_summary",
    ...orchestratorToolSpec("attendance_summary"),
    access: { kind: "permissions", permissions: ["reports.analytics.read", "attendance.read"] },
    effect: "read",
    args: termArgs,
    outputFields: ["status", "term", "termRatePercent", "trend", "lowestClasses", "studentsBelowThreshold", "thresholdPercent", "classesWithMissingRegisters", "note"],
    conformanceCalls: [{}],
    run: ({ authCtx }, a) => withTerm(a.term, "attendance", async (id) => ({ ...attendanceSummary(await deps.attendanceReport(authCtx, id), await deps.groupSizes(authCtx, id)) })),
  };

  const academic: ReadToolDefinition<typeof termArgs> = {
    name: "academic_summary",
    ...orchestratorToolSpec("academic_summary"),
    access: { kind: "permissions", permissions: ["reports.analytics.read", "report-card.read"] },
    effect: "read",
    args: termArgs,
    outputFields: ["status", "term", "classes", "weakestSubjects", "note"],
    conformanceCalls: [{}],
    run: ({ authCtx }, a) => withTerm(a.term, "academic", async (id) => ({ ...academicSummary(await deps.academicReport(authCtx, id)) })),
  };

  const exams: ReadToolDefinition<typeof noArgs> = {
    name: "exam_status",
    ...orchestratorToolSpec("exam_status"),
    access: { kind: "permissions", permissions: ["cbt.read"] },
    effect: "read",
    args: noArgs,
    outputFields: ["status", "exams", "note"],
    conformanceCalls: [{}],
    async run({ authCtx }) {
      const out = examStatus(await deps.recentExams(authCtx));
      show("exams", null);
      return { status: "ok", ...out };
    },
  };

  return [finance, debtors, attendance, academic, exams] as unknown as Def[];
}
