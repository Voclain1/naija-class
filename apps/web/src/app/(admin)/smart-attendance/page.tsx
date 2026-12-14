"use client";

/**
 * Smart Attendance — overview dashboard.
 *
 * Today's figures are the server-aggregated contract 1.2 dashboard totals
 * (GET /read/dashboard), labelled as-of the fetch time. Absences are never
 * inferred: gate silence has no attendance meaning.
 */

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

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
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
  getDashboard,
  getPolicy,
} from "@/lib/smart-attendance/smart-attendance-api";
import {
  dashboardGroup,
  formatMinutes,
  todayLagos,
} from "@/lib/smart-attendance/logic";

interface OverviewData {
  policy: unknown;
  dashboard: Awaited<ReturnType<typeof getDashboard>>;
  fetchedAt: Date;
}

export default function SmartAttendanceOverviewPage() {
  const today = todayLagos();
  const { data, error, loading, reload } = useAsync<OverviewData>(async () => {
    const [policy, dashboard] = await Promise.all([
      getPolicy(),
      getDashboard(today),
    ]);
    return { policy, dashboard, fetchedAt: new Date() };
  }, [today]);

  const students = dashboardGroup(data?.dashboard, "STUDENT");
  const staff = dashboardGroup(data?.dashboard, "STAFF");
  const lateTotal = students.late + staff.late;
  const attentionTotal =
    students.missingCheckout +
    staff.missingCheckout +
    students.reviewRequired +
    staff.reviewRequired +
    (data?.dashboard.sequenceExceptions ?? 0);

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
      ) : data ? (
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
              Figures below are the whole-school totals for{" "}
              <strong className="text-foreground">{data.dashboard.day}</strong>{" "}
              (Africa/Lagos), as of{" "}
              {data.fetchedAt.toLocaleTimeString("en-NG", {
                timeZone: "Africa/Lagos",
                hour: "numeric",
                minute: "2-digit",
              })}{" "}
              WAT, aggregated by the server from gate scans. People who have
              not scanned are not counted as absent.
            </p>
          </Panel>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label="Students checked in"
              value={students.checkedIn}
              hint={`${students.inside} still inside · ${students.late} late`}
              tone="emerald"
              icon={<GraduationCap className="h-5 w-5" />}
              href="/smart-attendance/students"
            />
            <StatCard
              label="Staff checked in"
              value={staff.checkedIn}
              hint={`${staff.inside} still inside · ${staff.late} late`}
              tone="sky"
              icon={<Users className="h-5 w-5" />}
              href="/smart-attendance/staff"
            />
            <StatCard
              label="Late arrivals"
              value={lateTotal}
              hint="Judged against policy arrival + grace"
              tone="gold"
              icon={<Clock className="h-5 w-5" />}
              href="/smart-attendance/reports"
            />
            <StatCard
              label="Needs attention"
              value={attentionTotal}
              hint={`${students.missingCheckout + staff.missingCheckout} missing check-out · ${students.reviewRequired + staff.reviewRequired} flagged for review · ${data.dashboard.sequenceExceptions} sequence exceptions`}
              tone="rose"
              icon={<TriangleAlert className="h-5 w-5" />}
              href="/smart-attendance/exceptions"
            />
          </div>

          <div className="grid min-w-0 gap-5 lg:grid-cols-3">
            <Panel
              title="Inside now"
              description="Server totals for today — checked in, still inside, and completed time. Open Students or Staff for the named records behind these figures."
              className="lg:col-span-2"
            >
              {students.checkedIn + staff.checkedIn === 0 ? (
                <EmptyNote
                  title="No scans recorded yet today"
                  body="No gate scans have landed for this school day yet. Open the gate scanner to record arrivals."
                  action={
                    <Button asChild size="sm">
                      <Link href="/gate">
                        <ScanLine className="h-4 w-4" aria-hidden /> Gate scanner
                      </Link>
                    </Button>
                  }
                />
              ) : (
                <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
                  {[
                    { label: "Students", group: students },
                    { label: "Staff", group: staff },
                  ].map(({ label, group }) => (
                    <div
                      key={label}
                      className="rounded-2xl border border-border/80 bg-stone-50 p-4 dark:bg-stone-900/40"
                    >
                      <dt className="text-sm font-semibold">{label}</dt>
                      <dd className="mt-2 flex flex-col gap-1 text-sm tabular-nums text-muted-foreground">
                        <span><strong className="text-foreground">{group.inside}</strong> still inside of {group.checkedIn} checked in</span>
                        <span>{group.late} late · {formatMinutes(group.completedMinutes)} completed</span>
                        <span>{group.missingCheckout} missing check-out · {group.reviewRequired} for review</span>
                      </dd>
                    </div>
                  ))}
                </dl>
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
