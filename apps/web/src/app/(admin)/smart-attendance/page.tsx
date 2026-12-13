"use client";

/**
 * Smart Attendance — overview dashboard.
 *
 * Today's figures come from two bounded day pages (students + staff,
 * limit 100 each). They are labelled as bounded and as-of the fetch time;
 * they are never presented as whole-school totals.
 */

import { useMemo } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Clock,
  GraduationCap,
  LogOut,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  TriangleAlert,
  Users,
} from "lucide-react";
import type { PresenceDayDto } from "@school-kit/types";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  BoundedNote,
  DayTable,
  EmptyNote,
  ErrorState,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  StatCard,
  pick,
  useAsync,
} from "@/components/smart-attendance/workspace";
import {
  getPolicy,
  listDays,
} from "@/lib/smart-attendance/smart-attendance-api";
import { summarizeDays, todayLagos } from "@/lib/smart-attendance/logic";

const PAGE_LIMIT = 100;

interface OverviewData {
  policy: unknown;
  students: { data: PresenceDayDto[]; hasMore: boolean };
  staff: { data: PresenceDayDto[]; hasMore: boolean };
  fetchedAt: Date;
}

export default function SmartAttendanceOverviewPage() {
  const today = todayLagos();
  const { data, error, loading, reload } = useAsync<OverviewData>(async () => {
    const [policy, students, staff] = await Promise.all([
      getPolicy(),
      listDays({ day: today, kind: "STUDENT", limit: PAGE_LIMIT, offset: 0 }),
      listDays({ day: today, kind: "STAFF", limit: PAGE_LIMIT, offset: 0 }),
    ]);
    return { policy, students, staff, fetchedAt: new Date() };
  }, [today]);

  const summary = useMemo(() => {
    if (!data) return null;
    const all = [...data.students.data, ...data.staff.data];
    return { all, stats: summarizeDays(all) };
  }, [data]);

  const policyEnabled = pick<boolean>(data?.policy, "enabled");
  const policyVersion = pick<number>(data?.policy, "version", "policyVersion");

  return (
    <SmartAttendanceShell
      active="overview"
      title="Gate overview"
      subtitle="Who is in, who is late, and what needs a second look — for today, as the gate recorded it."
      actions={
        <>
          <Button asChild variant="secondary" size="sm">
            <Link href="/gate">
              <ScanLine className="h-4 w-4" aria-hidden /> Open gate scanner
            </Link>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={reload}
            disabled={loading}
            className="bg-white/10 text-emerald-50 ring-1 ring-inset ring-white/20 hover:bg-white/20"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden />
            Refresh
          </Button>
        </>
      }
    >
      {loading && !data ? (
        <LoadingState label="Reading today's gate record…" />
      ) : error && !data ? (
        <ErrorState error={error} onRetry={reload} title="Could not load the overview" />
      ) : data && summary ? (
        <>
          <Panel
            title={
              <span className="flex flex-wrap items-center gap-2">
                <ShieldCheck className="h-5 w-5 text-emerald-700 dark:text-emerald-400" aria-hidden />
                Attendance policy
                {policyEnabled === undefined ? (
                  <Badge variant="muted">Status unknown</Badge>
                ) : policyEnabled ? (
                  <Badge variant="success">Enabled</Badge>
                ) : (
                  <Badge variant="warning">Disabled — scans are not being recorded</Badge>
                )}
                {policyVersion !== undefined ? (
                  <Badge variant="outline">Version {policyVersion}</Badge>
                ) : null}
              </span>
            }
            description={
              policyEnabled === false
                ? "Smart Attendance is switched off for this school. Turn it on in Policy before expecting gate scans to land."
                : "Arrival times, grace and school days live in Policy. Changes apply to new scans; days already recorded keep the policy version they were judged under."
            }
            actions={
              <Button asChild variant="outline" size="sm">
                <Link href="/smart-attendance/policy">
                  Open policy <ArrowRight className="h-4 w-4" aria-hidden />
                </Link>
              </Button>
            }
          >
            <p className="text-sm text-muted-foreground">
              Figures below cover the first {PAGE_LIMIT} student days and first{" "}
              {PAGE_LIMIT} staff days recorded for{" "}
              <strong className="text-foreground">{today}</strong> (Africa/Lagos),
              as of{" "}
              {data.fetchedAt.toLocaleTimeString("en-NG", {
                timeZone: "Africa/Lagos",
                hour: "numeric",
                minute: "2-digit",
              })}{" "}
              WAT. They are a bounded snapshot, not whole-school totals
              {data.students.hasMore || data.staff.hasMore
                ? " — more records exist beyond this page."
                : "."}
            </p>
          </Panel>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label="Students recorded"
              value={data.students.data.length}
              hint={data.students.hasMore ? `First ${PAGE_LIMIT} only — more exist` : "In today's bounded page"}
              tone="emerald"
              icon={<GraduationCap className="h-5 w-5" />}
              href="/smart-attendance/students"
            />
            <StatCard
              label="Staff recorded"
              value={data.staff.data.length}
              hint={data.staff.hasMore ? `First ${PAGE_LIMIT} only — more exist` : "In today's bounded page"}
              tone="sky"
              icon={<Users className="h-5 w-5" />}
              href="/smart-attendance/staff"
            />
            <StatCard
              label="Late arrivals"
              value={summary.stats.late}
              hint="Within the bounded pages above, judged against policy arrival + grace"
              tone="gold"
              icon={<Clock className="h-5 w-5" />}
              href="/smart-attendance/reports"
            />
            <StatCard
              label="Needs attention"
              value={summary.stats.missingCheckout + summary.stats.reviewRequired}
              hint={`${summary.stats.missingCheckout} missing check-out · ${summary.stats.reviewRequired} flagged for review`}
              tone="rose"
              icon={<TriangleAlert className="h-5 w-5" />}
              href="/smart-attendance/exceptions"
            />
          </div>

          <div className="grid min-w-0 gap-5 lg:grid-cols-3">
            <Panel
              title="Still on site"
              description="Open visits in today's bounded pages — checked in, not yet checked out."
              className="lg:col-span-2"
            >
              {summary.all.filter((d) => d.openSince).length === 0 ? (
                <EmptyNote
                  title="Nobody is shown as still in"
                  body="Either everyone in the bounded pages has checked out, or no scans have landed yet today. Open the gate scanner to record arrivals."
                  action={
                    <Button asChild size="sm">
                      <Link href="/gate">
                        <ScanLine className="h-4 w-4" aria-hidden /> Gate scanner
                      </Link>
                    </Button>
                  }
                />
              ) : (
                <div className="flex min-w-0 flex-col gap-3">
                  <DayTable
                    days={summary.all.filter((d) => d.openSince).slice(0, 12)}
                    caption="People still on site today"
                  />
                  <BoundedNote
                    shown={Math.min(12, summary.all.filter((d) => d.openSince).length)}
                    hasMore={summary.all.filter((d) => d.openSince).length > 12}
                    noun="open visits"
                  />
                </div>
              )}
            </Panel>

            <Panel title="Quick actions" description="The jobs admins reach for most.">
              <ul className="flex flex-col gap-2">
                {[
                  { href: "/gate", label: "Run the gate scanner", icon: <ScanLine className="h-4 w-4" aria-hidden /> },
                  { href: "/smart-attendance/exceptions", label: "Clear exceptions", icon: <TriangleAlert className="h-4 w-4" aria-hidden /> },
                  { href: "/smart-attendance/stations", label: "Manage gate stations", icon: <ShieldCheck className="h-4 w-4" aria-hidden /> },
                  { href: "/smart-attendance/reports", label: "Run a report", icon: <Clock className="h-4 w-4" aria-hidden /> },
                  { href: "/smart-attendance/reviews", label: "Offline reviews", icon: <LogOut className="h-4 w-4" aria-hidden /> },
                ].map((item) => (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-border/70 bg-stone-50 px-3.5 py-2.5 text-sm font-medium transition-colors hover:border-emerald-600/40 hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-stone-900/40 dark:hover:bg-emerald-950/40"
                    >
                      <span className="flex items-center gap-2.5">
                        <span className="text-emerald-700 dark:text-emerald-400">{item.icon}</span>
                        {item.label}
                      </span>
                      <ArrowRight className="h-4 w-4 text-muted-foreground" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                Offline capture in the web browser is disabled by design — a
                browser tab is not a safe place to queue gate scans. Enrolled
                devices handle offline capture where enabled in Settings.
              </p>
            </Panel>
          </div>
        </>
      ) : null}
    </SmartAttendanceShell>
  );
}
