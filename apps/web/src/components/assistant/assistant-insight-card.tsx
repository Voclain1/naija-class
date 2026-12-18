"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { type AssistantInsightKind } from "@school-kit/types";
import { ApiError } from "@/lib/api-client";
import { getAdminDashboard } from "@/lib/dashboard/dashboard-api";
import { getAcademicReport, getAttendanceReport } from "@/lib/reports/analytics-api";
import { listCbtSittings } from "@/lib/cbt/cbt-api";
import { cbtStatusLabel } from "@/lib/cbt/cbt-format";
import { formatKobo } from "@/lib/finance/format";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { canShowCollectionAmounts, visibleAcademicClasses, visibleInsightCount } from "@/lib/assistant/insight-display";

const cards = {
  finance: { title: "Fee collection", href: "/finance/dashboard", permissions: ["dashboard.read", "finance.dashboard.read"] },
  debtors: { title: "Outstanding fees", href: "/finance/debtors", permissions: ["dashboard.read", "finance.debtors.read"] },
  attendance: { title: "Attendance", href: "/reports/attendance", permissions: ["reports.analytics.read", "attendance.read"] },
  academic: { title: "Academic performance", href: "/reports/academic", permissions: ["reports.analytics.read", "report-card.read"] },
  exams: { title: "Online examinations", href: "/teacher/cbt", permissions: ["cbt.read"] },
} as const;

async function loadInsight(kind: AssistantInsightKind, termId: string | null): Promise<ReactNode> {
  if (kind === "exams") {
    const exams = (await listCbtSittings()).slice(0, 5);
    return exams.length ? <><p className="text-muted-foreground">Recent school sittings across terms</p><ul className="divide-y">{exams.map((exam) => <li key={exam.id} className="py-2">
      <Link className="font-medium text-primary underline" href={`/teacher/cbt/${encodeURIComponent(exam.id)}/results`}>{exam.title}</Link>
      <p className="text-muted-foreground">{exam.termName && `${exam.termName} · `}{cbtStatusLabel(exam.status)} · {visibleInsightCount(exam.candidateCount)} candidates</p>
    </li>)}</ul></> : "No online exams are available.";
  }
  if (kind === "attendance") {
    const report = await getAttendanceReport(termId ?? undefined);
    // The report's cells count marks, not distinct students. Those counts
    // cannot establish a safe denominator for a class preview.
    return report.term ? "Open the attendance report for rates and register details." : "No attendance term is available.";
  }
  if (kind === "academic") {
    const report = await getAcademicReport(termId ?? undefined);
    const groups = visibleAcademicClasses(report.classes).slice(0, 5);
    return groups.length ? <dl className="space-y-1">{groups.map((group) => (
      <div key={group.groupId} className="flex flex-wrap justify-between gap-x-3">
        <dt>{group.label}</dt>
        <dd className="tabular-nums">{group.averageHundredths === null ? "Not recorded" : `${(group.averageHundredths / 100).toFixed(1)}%`}</dd>
      </div>
    ))}</dl> : "No released class averages are available for this preview.";
  }
  if (!termId) return "Choose a term in the finance workspace to view figures.";
  const report = await getAdminDashboard(termId);
  // Finance visibility (2026-12-19): fees/outstanding are null unless this
  // viewer may see amounts.
  if (!report.fees || !report.outstanding) return "Finance figures are not enabled for your role.";
  if (report.enrolled.count < 5) return "Figures are unavailable for this group.";
  const debtorCount = visibleInsightCount(report.outstanding.debtorCount);
  const amounts = canShowCollectionAmounts(report.enrolled.count, report.outstanding.debtorCount);
  if (kind === "debtors") return <p><strong>{debtorCount}</strong> with outstanding fees{amounts && <> · {formatKobo(report.outstanding.amount)}</>}</p>;
  return amounts ? <dl className="grid grid-cols-2 gap-2 tabular-nums">
    <div><dt className="text-muted-foreground">Collected</dt><dd className="break-words font-semibold">{formatKobo(report.fees.collected)}</dd></div>
    <div><dt className="text-muted-foreground">Billed</dt><dd className="break-words font-semibold">{formatKobo(report.fees.billed)}</dd></div>
    <div><dt className="text-muted-foreground">Collection rate</dt><dd>{report.fees.percent}%</dd></div>
  </dl> : "Figures are unavailable for this group.";
}

export function AssistantInsightCard({ kind, termId }: { kind: AssistantInsightKind; termId: string | null }) {
  const card = cards[kind];
  const { permissions } = useAuth();
  const allowed = card.permissions.every((permission) => hasPermission(permissions, permission));
  const [content, setContent] = useState<ReactNode>(null);
  const [state, setState] = useState<"loading" | "ready" | "denied" | "error">("loading");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!allowed) return;
    let active = true;
    void loadInsight(kind, termId).then((result) => {
      if (active) { setContent(result); setState("ready"); }
    }).catch((reason: unknown) => {
      if (active) setState(reason instanceof ApiError && reason.status === 403 ? "denied" : "error");
    });
    return () => { active = false; };
  }, [kind, termId, allowed, revision]);

  const denied = !allowed || state === "denied";
  return <article className="min-w-0 space-y-2 rounded-xl border bg-background p-3 text-sm [overflow-wrap:anywhere]">
    <h3 className="font-semibold">{card.title}</h3>
    {denied ? <p className="text-muted-foreground">Your account can’t see this report.</p>
      : state === "loading" ? <p role="status">Loading report…</p>
        : state === "error" ? <p role="alert">Could not load the report. <button type="button" className="underline" onClick={() => { setState("loading"); setRevision(revision + 1); }}>Retry</button></p>
          : <div>{content}</div>}
    {!denied && <Link href={card.href} className="block w-fit font-medium text-primary underline underline-offset-4">Open report</Link>}
  </article>;
}
