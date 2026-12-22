"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { CalendarCheck, ClipboardList, Users, Wallet } from "lucide-react";
import { useEffect, useState } from "react";

import type { AdminDashboardDto, DashboardAlertType } from "@school-kit/types";

import { SchoolDayArt } from "@/components/brand/school-day-art";
import { AttendanceSparkline } from "@/components/admin/attendance-sparkline";
import { DashboardActionBar } from "@/components/admin/dashboard-action-bar";
import { SchoolProfileCard } from "@/components/admin/school-profile-card";
import { CollectionByLevel } from "@/components/finance/collection-by-level";
import { BrandLoadingInline } from "@/components/brand-loading-screen";
import { Badge } from "@/components/ui/badge";
import { PendingTransfers, useSchoolPendingTransfers } from "@/components/finance/pending-transfers";
import { AlertList } from "@/components/shared/alert-list";
import { InlineAlert } from "@/components/shared/inline-alert";
import { LogoReminder } from "@/components/dashboard/logo-reminder";
import { SetupProgressChip } from "@/components/dashboard/setup-progress-chip";
import { SetupIntroduction } from "@/components/dashboard/setup-introduction";
import { SetupChecklist } from "@/components/setup/setup-checklist";
import { useSetupState } from "@/lib/setup-state/use-setup-state";
import { StatCard } from "@/components/shared/stat-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getAdminDashboard } from "@/lib/dashboard/dashboard-api";
import { dashboardErrorMessage } from "@/lib/dashboard/dashboard-error-copy";
import { formatKobo } from "@/lib/finance/format";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { homeRouteForRoles } from "@/lib/auth/home-route";

const ALERT_LABELS: Record<DashboardAlertType, string> = {
  overdue_fees: "Overdue invoices",
  pending_report_card_approval: "Report cards awaiting your approval",
  pending_staff_invitations: "Pending staff invitations",
  // Phase 9 / CP7.1 — admission applications not yet looked at.
  new_admission_applications: "New admission applications",
  unread_messages: "Unread messages from parents",
  flagged_messages: "Flagged conversations",
  // 2026-10-19 — store items at or below their reorder level.
  low_stock_items: "Store items running low",
  // 2026-10-24 — people who asked, from the app, for their account to be deleted.
  account_deletion_requests: "Account deletion requests",
  // 2026-10-25 — the owner has not confirmed the current data protection terms.
  data_protection_unconfirmed: "Data protection terms to confirm",
  // Phase 8 / CP2 (§16 Q33) — count of active term-health signals; links to /reports.
  term_health: "Term setup issues to fix",
};

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export default function DashboardPage() {
  const { user, school, roles, permissions, status } = useAuth();
  const router = useRouter();
  // Roles QA (2026-12-20): a bursar (no dashboard.read) reaching /dashboard
  // directly met "Could not load dashboard" from the 403. Send each role to
  // its own home instead of fetching a dashboard it cannot read.
  const canReadDashboard = hasPermission(permissions, "dashboard.read");
  useEffect(() => {
    if (status === "authed" && !canReadDashboard) router.replace(homeRouteForRoles(roles));
  }, [status, canReadDashboard, roles, router]);
  const canReadTransfers = roles.some((role) => ["owner", "admin", "bursar"].includes(role.key)) && hasPermission(permissions, "payment.read");
  const pendingSummary = useSchoolPendingTransfers(canReadTransfers ? school?.id : undefined);
  // Started here, at mount, so it runs alongside the term lookup and the
  // dashboard request instead of after them, and shared by the checklist and
  // the progress chip (one request, not one each). A brand-new school's
  // dashboard was a chain of round trips: term, then dashboard, then setup
  // state, twice (owner report, 2026-10-11).
  const setup = useSetupState();
  const searchParams = useSearchParams();
  const termId = searchParams.get("termId") ?? "";
  const noAcademicYear = searchParams.get("noAcademicYear") === "1";

  const [dashboard, setDashboard] = useState<AdminDashboardDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!termId || !canReadDashboard) return;
    // Superseded-response guard. Without it, switching term while a fetch is
    // in flight lets the OLD request settle over the new one — and because
    // `error` is checked before `dashboard` when rendering below, a stale
    // rejection landing after a fresh success shows the error banner over
    // data that loaded perfectly well. The stale `.finally` would also clear
    // `loading` while the current request was still running.
    let current = true;
    setLoading(true);
    setError(null);
    getAdminDashboard(termId)
      .then((d) => {
        if (current) setDashboard(d);
      })
      .catch((e) => {
        // dashboardErrorMessage still runs for a superseded request: the
        // failure was real and worth capturing even though this render no
        // longer wants to show it.
        const message = dashboardErrorMessage(e);
        if (current) setError(message);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [termId, canReadDashboard]);

  // A brand-new school (every real signup) has no academic year yet — the
  // term selector in the topbar sets ?noAcademicYear=1 once it confirms
  // there's genuinely nothing to select, rather than this page waiting on a
  // termId that will never arrive (found via the real e2e happy-path run,
  // 2026-07-26 — this is the FIRST state every new school's dashboard hits).
  if (noAcademicYear) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-6">
        <div>
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">Dashboard</h1>
          <p className="text-sm text-muted-foreground">
            Set up your academic year and terms to see your dashboard.
          </p>
        </div>
        <Card>
          <CardHeader className="items-start">
            <CardTitle className="text-lg">Set up your first academic year</CardTitle>
            <CardDescription>
              Define your academic year and terms first — everything else on this dashboard is scoped
              to a term.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link href="/settings/academic/years">Set up academic year</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // The term selector lives in the topbar and writes ?termId= once it
  // resolves the school's current term — until then, this page just waits.
  //
  // Branded (not bare-text) loading state, 2026-08-02: this page does real
  // server-side aggregation (enrollment + fees + attendance + report-card +
  // invitation counts in one call) and is the most-viewed page in the app,
  // so a slow fetch here — e.g. a Neon free-tier cold-start reconnect — is
  // the worst place to show a frozen/blank screen. `loading` already tracks
  // the real fetch's actual pending duration exactly (set true immediately
  // before getAdminDashboard(), false in its .finally()), so rendering
  // BrandLoadingInline here for as long as this condition holds is honest by
  // construction — no artificial minimum duration, no fixed timer. This is
  // an interim mitigation for the Neon autosuspend issue, not a fix for it —
  // see docs/deferred.md.
  if (!canReadDashboard || !termId || loading) {
    return <BrandLoadingInline />;
  }

  if (error) {
    return (
      <InlineAlert title="Could not load dashboard" action={{ label: "Retry", onClick: () => window.location.reload() }}>
        {error}
      </InlineAlert>
    );
  }

  if (!dashboard) return null;

  // An empty school still deserves the real dashboard: zero values are honest,
  // and the setup checklist is optional guidance rather than a replacement page.
  // Finance visibility (2026-12-19): fees/outstanding are null unless the
  // server resolved this viewer as a figure viewer (owner/admin/bursar, or
  // an admin-enabled grant). SUMMARY viewers get counts, no amounts.
  const fees = dashboard.fees;
  const outstanding = dashboard.outstanding;
  const financeSummary = dashboard.financeSummary;
  const isEmpty = dashboard.enrolled.count === 0 && (fees?.billed ?? 0) === 0;

  const enrolledDelta =
    dashboard.enrolled.previousTermCount === null
      ? null
      : dashboard.enrolled.count - dashboard.enrolled.previousTermCount;

  const isOversight = roles.some((r) => ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"].includes(r.key));
  const isOwnerAdmin = roles.some((r) => r.key === "owner" || r.key === "admin");
  // Oversight (Principal/Head/Vice/Assistant leadership) sees
  // school operations, not owner/admin account housekeeping. Finance
  // figures do NOT stay by default (2026-12-19): the server nulls them
  // unless an admin enabled finance for the role/person. Each alert is also gated on the
  // permission its destination enforces, so nobody is offered a card that
  // 403s (overdue fees -> finance/debtors, invitations -> staff admin,
  // admissions manage/admit actions -> admission permissions). This is
  // presentation only; the dashboard API must still filter server-side.
  const ALERT_PERMISSIONS: Partial<Record<DashboardAlertType, string>> = {
    overdue_fees: "payment.read",
    pending_report_card_approval: "report-card.read",
    pending_staff_invitations: "user.read",
    new_admission_applications: "admission.read",
    unread_messages: "messages.read",
    flagged_messages: "messages.oversee",
    term_health: "reports.completeness.read",
  };
  const visibleAlerts = dashboard.needsYouToday.filter((a) => {
    if (!isOwnerAdmin && ["account_deletion_requests", "data_protection_unconfirmed", "low_stock_items"].includes(a.type)) return false;
    const permission = ALERT_PERMISSIONS[a.type];
    return !permission || hasPermission(permissions, permission);
  });
  // Marking is form-teacher/owner/admin; oversight reads registers.
  const canMarkAttendance = hasPermission(permissions, "attendance.mark");
  const pendingTransferCount = pendingSummary ?? dashboard.bankTransfers?.pendingCount ?? 0;
  const actionItemCount = visibleAlerts.reduce((total, a) => total + a.count, pendingTransferCount);

  return (
    <div className="flex flex-col gap-8">
      {isEmpty && isOwnerAdmin && <SetupIntroduction setup={setup} schoolId={school?.id ?? ""} />}
      {/* The A/B quick actions live in the TOPBAR, not here. This page used to
          render its own "A · Command" / "B · Ledger" pair plus a second
          CommandDialog instance, which meant /dashboard showed both sets at
          once after the topbar pills shipped. The topbar version is the one to
          keep: it is present on every admin page, its Ledger action is
          permission-gated off the filtered nav list (the page-level one was
          NOT — it rendered for roles that would 403 on /finance/dashboard),
          and its accessible names are real phrases rather than "A · Command".
          See components/admin/quick-action-pills.tsx. */}
      {/* Greeting and actions share ONE row (flex-wrap, so the buttons drop
          under the greeting on narrow screens rather than overflowing it).
          The status pill and the brief line stay inside the greeting block. */}
      <div className="dashboard-welcome flex flex-wrap items-end justify-between gap-4">
        <Link href="/what-changed" className="flex min-h-11 items-center rounded-full border bg-card px-4 py-2 text-sm font-semibold shadow-sm transition hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">What&apos;s new →</Link>
        <SchoolDayArt className="dashboard-welcome-art" />
        <div>
        {/* Freshness first, and it is a real claim: `asOf` is stamped by the
            server when it computed THIS response, not a client clock. The dot
            is decorative — the text carries the meaning. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 font-medium text-primary">
            <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-primary" />
            Live as of{" "}
            {new Date(dashboard.asOf).toLocaleTimeString("en-NG", {
              hour: "numeric",
              minute: "2-digit",
            })}
          </span>
          <span className="text-muted-foreground">{dashboard.termName}</span>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground sm:text-4xl">
            {greeting()}, <span className="welcome-highlight">{user?.firstName ?? ""}</span>
          </h1>
          {isOwnerAdmin && <SetupProgressChip setup={setup} />}
        </div>
        {school?.name && (
          <p className="mt-1 text-sm text-muted-foreground">
            {isOversight && !isOwnerAdmin ? `Here is your whole-school oversight brief for ${school.name} — attendance, classes, results and approvals.` : `Here is your daily administrative brief for ${school.name}.`}
          </p>
        )}
        </div>

        <DashboardActionBar />
      </div>

      {isOwnerAdmin && setup.setupState?.status === "established" && <LogoReminder />}

      {/* #627 term lifecycle banner (minimal, additive — #623 overlap):
          a finished/ending current term must say so with the rollover
          steps, not present as live. Nothing here moves automatically. */}
      {dashboard.termLifecycle &&
        (dashboard.termLifecycle.state === "CURRENT_TERM_ENDED" ||
          dashboard.termLifecycle.state === "CURRENT_TERM_ENDING_SOON") && (
          <div className="rounded-md border border-amber-300/60 bg-amber-50 p-4 text-sm text-amber-900">
            <p className="font-medium">
              {dashboard.termLifecycle.state === "CURRENT_TERM_ENDED"
                ? `${dashboard.termLifecycle.currentTerm?.name ?? "The current term"} has ended${
                    dashboard.termLifecycle.currentTerm
                      ? ` (${dashboard.termLifecycle.currentTerm.endDate})`
                      : ""
                  } but is still marked current.`
                : `${dashboard.termLifecycle.currentTerm?.name ?? "The current term"} ends in ${
                    dashboard.termLifecycle.daysUntilEnd ?? 0
                  } day${dashboard.termLifecycle.daysUntilEnd === 1 ? "" : "s"}${
                    dashboard.termLifecycle.currentTerm
                      ? ` (${dashboard.termLifecycle.currentTerm.endDate})`
                      : ""
                  }.`}
            </p>
            <p className="mt-1">
              {dashboard.termLifecycle.nextTerm
                ? `Roll students into ${dashboard.termLifecycle.nextTerm.name}, then make it the current term. Nothing moves automatically.`
                : "No next term exists yet. Create it in Settings → Academic, roll students into it, then make it current — or edit the dates below if they are wrong."}
            </p>
            <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-medium">
              {dashboard.termLifecycle.promoteHref && (
                <Link href={dashboard.termLifecycle.promoteHref} className="underline">
                  Roll students into {dashboard.termLifecycle.nextTerm?.name ?? "the next term"}
                </Link>
              )}
              <Link href={dashboard.termLifecycle.settingsHref} className="underline">
                {dashboard.termLifecycle.nextTerm
                  ? `Make ${dashboard.termLifecycle.nextTerm.name} current`
                  : "Create the next term"}
              </Link>
              <Link href={dashboard.termLifecycle.settingsHref} className="underline">
                Edit term dates
              </Link>
            </p>
          </div>
        )}

      {/* A partly-configured school reaches this branch as soon as it has one
          enrolled student or one billed fee — well before setup is finished.
          SetupChecklist renders nothing once the API calls the school
          established, so this is not permanent furniture; it is here so that
          progress on the roster does not make the remaining steps vanish. */}
      {/* #632: the ordered checklist lives on the dashboard itself, not only
          in the five-second first-visit introduction. It renders nothing
          once the API calls the school established, and its percentage is
          the same single measure as the chip beside the greeting. */}
      {isOwnerAdmin && <SetupChecklist setup={setup} />}

      {/* KPI row */}
      <div className="dashboard-stats grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
        <StatCard
          label="Enrolled"
          value={String(dashboard.enrolled.count)}
          icon={<Users className="h-4 w-4" />}
          context={
            enrolledDelta === null
              ? "No prior term to compare"
              : `${enrolledDelta >= 0 ? "+" : ""}${enrolledDelta} vs last term`
          }
          footer="Pupils on the active register"
        />
        {fees && (
          <StatCard
            appearance="mint"
            label="Fees collected"
            value={formatKobo(fees.collected)}
            icon={<Wallet className="h-4 w-4" />}
            context={`${fees.percent}% of ${formatKobo(fees.billed)} billed`}
            footer={
              // A meter, not a second number: one ratio against a limit. Capped
              // so an over-collection (prepayments) cannot draw past the track.
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-primary/15">
                <div
                  className="h-full rounded-full bg-primary"
                  style={{ width: `${Math.min(100, Math.max(0, fees.percent))}%` }}
                />
              </div>
            }
          />
        )}
        {!fees && financeSummary && (
          <StatCard
            appearance="mint"
            label="Fees summary"
            value={`${financeSummary.paidCount} paid`}
            icon={<Wallet className="h-4 w-4" />}
            context={`${financeSummary.debtorCount} still owing`}
            footer="Counts only — amounts are not shown for your role"
          />
        )}
        <StatCard
          appearance="gold"
          label="Attendance today"
          href="/teacher/attendance"
          actionLabel={canMarkAttendance ? "Take attendance" : "View attendance"}
          value={
            // 0 marked is NOT 0% present — the register simply has not been
            // taken yet. Same no-data-vs-zero distinction the trend chart and
            // the trajectory both encode. #627: today outside the selected
            // term is also "—", never another term's percentage.
            dashboard.attendanceToday.inSelectedTerm === false ||
            dashboard.attendanceToday.totalMarked === 0
              ? "—"
              : `${dashboard.attendanceToday.percentPresent}%`
          }
          icon={<CalendarCheck className="h-4 w-4" />}
          context={
            dashboard.attendanceToday.inSelectedTerm === false
              ? `Today is outside ${dashboard.attendanceToday.selectedTermName ?? dashboard.termName}`
              : dashboard.attendanceToday.totalMarked === 0
                ? "No register taken yet today"
                : `${dashboard.attendanceToday.absentCount} absent of ${dashboard.attendanceToday.totalMarked} marked`
          }
          footer={
            dashboard.attendanceToday.inSelectedTerm === false
              ? "Registers today belong to a different term"
              : `${dashboard.schoolProfile.completeness.attendanceToday.done} of ${dashboard.schoolProfile.completeness.attendanceToday.total} classes marked`
          }
        />
        {outstanding && (
          <StatCard
            label="Outstanding"
            value={formatKobo(outstanding.amount)}
            icon={<ClipboardList className="h-4 w-4" />}
            context={`${outstanding.debtorCount} in arrears`}
            tone={outstanding.amount > 0 ? "warning" : "default"}
            footer="Across issued, unpaid invoices"
          />
        )}
      </div>

      {/* Collection gets the wide column and "Needs you today" the narrow one.
          Previously these two plus the profile card shared a 2-up grid, which
          left whichever card came third stranded on its own row. A 3-column
          track with a 2-wide first card gives the breakdown the room its rows
          need and keeps the action list beside it rather than under it. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {fees && (
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle className="font-serif text-lg font-medium">Collection by class level</CardTitle>
              <CardDescription>Fees billed vs. collected this term, by class level.</CardDescription>
            </CardHeader>
            <CardContent>
              {/* Shared with /finance/dashboard — one component, so the two
                  screens cannot disagree about what a group row means. */}
              <CollectionByLevel groups={dashboard.collectionByGroup} />
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <div className="flex items-start justify-between gap-3">
              <CardTitle className="font-serif text-lg font-medium">Needs you today</CardTitle>
              {/* A real total, summed from the same rows rendered below — not
                  a decorative badge. Hidden entirely at zero rather than
                  showing "0 items", which would draw the eye to nothing. */}
              {actionItemCount > 0 && (
                // The shared Badge, not a hand-rolled span. The first version
                // used bg-secondary/20 — Gold Spark at 20% opacity over Paper,
                // which is a pale beige wash that does not read as gold at all.
                // Badge's "secondary" variant uses the FULL token with
                // secondary-foreground on top, which is a real gold pill with
                // dark text in both themes (both are defined in globals.css).
                <Badge variant="secondary" className="shrink-0">
                  {actionItemCount} {actionItemCount === 1 ? "item" : "items"}
                </Badge>
              )}
            </div>
            <CardDescription>
              Overdue invoices, pending approvals, and staff invitations that need action.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <PendingTransfers count={pendingTransferCount} />
            {(!pendingTransferCount || visibleAlerts.some((item) => item.count > 0)) && <AlertList
              items={visibleAlerts.map((alert) => ({
                key: alert.type,
                label: ALERT_LABELS[alert.type],
                count: alert.count,
                href: alert.href,
              }))}
            />}
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* School profile — the school's actual state right now. No status
            light and no "last synced" line; see school-profile-card.tsx. */}
        <Card>
          <CardHeader>
            <CardTitle className="font-serif text-lg font-medium">School profile</CardTitle>
          </CardHeader>
          <CardContent>
            <SchoolProfileCard profile={dashboard.schoolProfile} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="font-serif text-lg font-medium">Attendance, last eight weeks</CardTitle>
            <CardDescription>
              Weeks with no register taken are left blank, not drawn as zero.
              {dashboard.attendanceToday.inSelectedTerm === false
                ? ` Showing only weeks inside ${dashboard.termName}.`
                : ""}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AttendanceSparkline weeks={dashboard.attendanceTrend} />
          </CardContent>
        </Card>
      </div>

    </div>
  );
}
