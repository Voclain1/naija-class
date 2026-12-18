"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, BellRing, FileText, Receipt, Scale, Users, Wallet } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type {
  AcademicYearDto,
  CollectionByLevelDto,
  DashboardCollectionGroupDto,
  FinanceDashboardDto,
  RevenueTrajectoryDto,
  TermDto,
} from "@school-kit/types";

import { BrandLoadingInline } from "@/components/brand-loading-screen";
import { CollectionByLevel } from "@/components/finance/collection-by-level";
import { RevenueTrajectoryChart } from "@/components/finance/revenue-trajectory-chart";
import { InlineAlert } from "@/components/shared/inline-alert";
import { StatCard } from "@/components/shared/stat-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ListExportMenu } from "@/components/shared/list-export-menu";
import { listAcademicYears, listTerms } from "@/lib/academic-years/academic-years-api";
import { resolveSchoolBankDetails } from "@school-kit/types";

import { resolvePaystackStatus } from "@/lib/finance/paystack-status";
import { cn } from "@/lib/utils";

import { hasPermission } from "@/lib/auth/has-permission";
import { resolveBillingWindow } from "@/lib/finance/billing-window";
import type { CsvColumn } from "@/lib/csv-export";
import { PendingTransfers, useSchoolPendingTransfers } from "@/components/finance/pending-transfers";
import { StudentFinanceSearch } from "@/components/finance/student-finance-search";
import { useAuth } from "@/lib/auth/use-auth";
import {
  getCollectionByLevel,
  getFinanceDashboard,
  getRevenueTrajectory,
} from "@/lib/finance/finance-api";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import { formatKobo } from "@/lib/finance/format";
import { ledgerDeepLinkHref } from "@/lib/finance/ledger-deep-link";

// Export columns for the class-level breakdown — the only tabular data on
// this page, and therefore the only thing an "Export" here can honestly mean.
//
// Money is written as NAIRA via the shared formatter, never raw kobo: this
// file opens in a spreadsheet in front of a school owner, and "450000" in a
// column headed Collected is a number wrong by a factor of 100.
//
// No extra permission gate, following the list exports' existing call sites
// on /finance/debtors and /finance/expenses: this exports rows already
// rendered on screen, so the read that fetched them is the gate.
const BY_LEVEL_EXPORT_COLUMNS: CsvColumn<DashboardCollectionGroupDto>[] = [
  { header: "Class level", accessor: (g) => g.label },
  { header: "Billed", accessor: (g) => formatKobo(g.billed) },
  { header: "Collected", accessor: (g) => formatKobo(g.collected) },
  { header: "Collection rate (%)", accessor: (g) => g.percent },
];

// /finance/dashboard — Phase 3 / Slice 14. Read-only aggregation, all
// numbers server-computed (CLAUDE.md: never compute money in the frontend).
//
// Term selector is the exact same year/term pattern as /finance/debtors —
// termId is a required query param server-side (no "current term" default),
// so the client resolves it the same way debtors already does.
//
// Stat tiles + one meter (dataviz skill: "a handful of headline numbers" is
// a KPI row, "a single ratio against a limit" is a meter — not a chart).
// Net position is the one genuine polarity signal here (above/below zero),
// so it's the one value that carries status color; everything else is a
// plain descriptive number in text tokens.

// Why this exists (2026-08-21): `bursar`'s home route is THIS page
// (home-route.ts), and the page only renders once a term is selected. Both
// selectors default off `isCurrent` — a MANUALLY set flag, never derived from
// dates, set only by POST /academic-years/:id/set-current and
// POST /terms/:id/set-current. When nothing is flagged current, the page fell
// back to "Select an academic year and term", which for a bursar is a dead
// end: PHASE_3_BURSAR_PERMISSIONS holds no academic-year.create,
// academic-year.update or term.update, so they can neither create a year nor
// mark one current, and nothing on screen said so or named who could.
//
// This deliberately does NOT resolve a term by date as a fallback.
// `isCurrent` is the codebase-wide definition of "current" (enrollments,
// student roster, teacher-scope all key off it); date-resolving here alone
// would let the finance dashboard report one term while the roster is in
// another — invoices attributed to a different term than the enrollments
// they belong to. An honest empty state beats a silent divergence.
//
// The zero-years case is the visible symptom of a known, deliberately-open
// root cause: every newly provisioned school lands with no academic year and
// no term through both onboarding paths (docs/deferred.md, #198). This names
// the situation; it does not paper over it.
function AcademicSetupNotice({ message, canFix }: { message: string; canFix: boolean }) {
  return (
    <div className="rounded-md border border-border bg-muted/40 px-4 py-3 text-sm">
      <p className="font-medium text-foreground">{message}</p>
      {canFix ? (
        <p className="mt-1 text-muted-foreground">
          Set one up in{" "}
          <Link href="/settings/academic" className="font-medium text-primary underline underline-offset-2">
            Settings → Academic
          </Link>
          .
        </p>
      ) : (
        <p className="mt-1 text-muted-foreground">
          Ask your school administrator to set this up in Settings → Academic. Finance figures stay
          empty until a current term is set.
        </p>
      )}
    </div>
  );
}

export default function FinanceDashboardPage() {
  const [years, setYears] = useState<AcademicYearDto[]>([]);
  const [yearId, setYearId] = useState("");
  const [terms, setTerms] = useState<TermDto[]>([]);
  const [termId, setTermId] = useState("");

  const [dashboard, setDashboard] = useState<FinanceDashboardDto | null>(null);
  const [trajectory, setTrajectory] = useState<RevenueTrajectoryDto | null>(null);
  const [byLevel, setByLevel] = useState<CollectionByLevelDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Resolved separately from `years.length` so the notice below can tell
  // "the school has no academic year" apart from "the fetch hasn't landed
  // yet" — both are an empty array, and only one of them is worth alarming
  // a bursar about.
  const [yearsLoaded, setYearsLoaded] = useState(false);
  const [termsLoaded, setTermsLoaded] = useState(false);
  // A FAILED academic-years fetch also leaves `years` empty. Without this,
  // a 403 would render "No academic year has been set up for this school
  // yet" — telling a bursar their school is misconfigured when the real
  // fault is a permission regression. That is precisely the misdiagnosis
  // this whole change exists to remove, so the notice stays suppressed
  // unless the load actually succeeded.
  const [yearsFailed, setYearsFailed] = useState(false);
  const [referenceError, setReferenceError] = useState<string | null>(null);

  // Per-section failure, tracked separately from `error` (which belongs to the
  // primary dashboard read). These two sections are SECONDARY reads: their
  // failure must not blank the KPI cards. That isolation was already right —
  // what was missing is that a failure produced NOTHING AT ALL. The section
  // simply disappeared, the raw error went to the console, and a bursar saw a
  // page that looked half-built rather than one reporting a problem. A section
  // that deletes itself on error is worse than an error message.
  const [trajectoryError, setTrajectoryError] = useState<string | null>(null);
  const [byLevelError, setByLevelError] = useState<string | null>(null);

  const { permissions, school, roles } = useAuth();
  const router = useRouter();
  const financeRole = roles.some((role) => ["owner", "admin", "bursar"].includes(role.key));
  // Finance visibility (2026-12-19): a partial grant (e.g. debtors only)
  // still shows the Finance nav item, which lands here. Send those viewers
  // to the first section their grant opens instead of a 403 dashboard.
  const canSeeOverview = hasPermission(permissions, "finance.dashboard.read");
  useEffect(() => {
    if (canSeeOverview) return;
    const target = hasPermission(permissions, "finance.debtors.read")
      ? "/finance/debtors"
      : hasPermission(permissions, "invoice.read")
        ? "/finance/invoices"
        : hasPermission(permissions, "payment.record")
          ? "/finance/payments/record"
          : null;
    if (target) router.replace(target);
  }, [canSeeOverview, permissions, router]);
  const pendingSummary = useSchoolPendingTransfers(financeRole && hasPermission(permissions, "payment.read") ? school?.id : undefined);
  // Where the term stands, derived from the trajectory's own week buckets
  // rather than the mockup's hard-coded "Week 3 of 13". Null whenever there
  // is nothing truthful to say — see resolveBillingWindow.
  const billingWindow = resolveBillingWindow(trajectory);
  // Same helper the settings preview and the reminder message use.
  const bankDetails = resolveSchoolBankDetails(school);
  const paystackStatus = resolvePaystackStatus(school);
  // The status links to the page that can change it, for anyone who can.
  // school.read is what gates the Settings nav item itself, so anyone without
  // it has no route there and gets plain text instead of a dead link.
  const canManagePayments = hasPermission(permissions, "school.read");

  useEffect(() => {
    listAcademicYears()
      .then((rows) => {
        setYears(rows);
        // Default to the current year/term if one is flagged, same UX shortcut
        // debtors doesn't have but is a cheap, obvious win for a dashboard.
        const current = rows.find((y) => y.isCurrent);
        if (current) setYearId(current.id);
      })
      .catch((e) => {
        logFinanceError("listAcademicYears", e);
        setYearsFailed(true);
        setReferenceError(financeErrorMessage(e));
      })
      .finally(() => setYearsLoaded(true));
  }, []);

  useEffect(() => {
    setTermId("");
    setTerms([]);
    setTermsLoaded(false);
    setReferenceError(null);
    setDashboard(null);
    if (!yearId) return;
    listTerms(yearId)
      .then((rows) => {
        setTerms(rows);
        const current = rows.find((t) => t.isCurrent);
        if (current) setTermId(current.id);
      })
      .catch((e) => {
        logFinanceError("listDashboardTerms", e);
        setReferenceError(financeErrorMessage(e));
      })
      .finally(() => setTermsLoaded(true));
  }, [yearId]);

  // Each secondary section loads through its own function so Retry can refetch
  // JUST that section — re-running the whole effect would also re-fetch the
  // KPI data that is already on screen and correct.
  const loadTrajectory = useCallback((id: string) => {
    setTrajectory(null);
    setTrajectoryError(null);
    return getRevenueTrajectory(id)
      .then((trajectory) => setTrajectory(trajectory))
      .catch((e) => {
        logFinanceError("getRevenueTrajectory", e);
        setTrajectoryError(financeErrorMessage(e));
      });
  }, []);

  const loadByLevel = useCallback((id: string) => {
    setByLevel(null);
    setByLevelError(null);
    return getCollectionByLevel(id)
      .then((byLevel) => setByLevel(byLevel))
      .catch((e) => {
        logFinanceError("getCollectionByLevel", e);
        setByLevelError(financeErrorMessage(e));
      });
  }, []);

  useEffect(() => {
    setDashboard(null);
    setTrajectory(null);
    setByLevel(null);
    setTrajectoryError(null);
    setByLevelError(null);
    setError(null);
    if (!termId) return;
    setLoading(true);
    loadTrajectory(termId);
    loadByLevel(termId);
    getFinanceDashboard(termId)
      .then((dashboard) => setDashboard(dashboard))
      .catch((e) => {
        // Previously stringified the raw error, which rendered the error's
        // class name ("ApiError: …") straight into the page. The raw error
        // still reaches the console; only the user-facing copy is sanitised.
        logFinanceError("getFinanceDashboard", e);
        setError(financeErrorMessage(e));
      })
      .finally(() => setLoading(false));
  }, [termId, loadTrajectory, loadByLevel]);

  return (
    <div className="finance-refresh mx-auto max-w-7xl space-y-4 py-1 sm:space-y-6 sm:py-3">
      <div className="rounded-2xl border bg-card px-4 py-3 shadow-sm sm:px-6 sm:py-5">
        <div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-emerald-700 dark:text-emerald-300">
              Finance workspace
            </p>
            {/* Dot + label, never an identifier. Amber for "switched off" and
                muted for "never set up" rather than red for both: neither is
                an error, and colouring a school's ordinary un-onboarded state
                as breakage teaches people to ignore the colour. */}
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <span
                aria-hidden
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  paystackStatus.state === "LIVE"
                    ? "bg-primary"
                    : paystackStatus.state === "CONFIGURED_OFF"
                      ? "bg-amber-500"
                      : "bg-muted-foreground/40",
                )}
              />
              {canManagePayments ? (
                <Link
                  href="/settings/finance/payments"
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {paystackStatus.label}
                </Link>
              ) : (
                paystackStatus.label
              )}
            </span>
          </div>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
            Finance overview
          </h1>
          {dashboard && (
            <p className="mt-1 text-sm text-muted-foreground">
              Showing figures for{" "}
              <span className="font-medium text-foreground">{dashboard.termName}</span>
            </p>
          )}
        </div>

      </div>

      {hasPermission(permissions, "invoice.read") && <StudentFinanceSearch />}
      <PendingTransfers count={pendingSummary ?? dashboard?.pendingBankTransfers?.pendingCount} />
      {/* Session + term. Previously two bare native <select> boxes with
          stacked labels in their own row — stock browser chrome sitting under
          a restyled page, which is most of why this screen read as
          unfinished. Now inline, on one line, with the label carried inside
          the control the way the rest of this restyle does it.

          Still native <select> underneath: it is keyboard- and
          screen-reader-correct for free, and on a phone it opens the OS
          picker, which beats any custom listbox a bursar would meet on a
          budget Android device. Only the chrome changed. */}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-border/70 bg-card/90 p-3 shadow-sm sm:p-4">
        <div className="inline-flex items-center gap-2 rounded-xl border border-input bg-background px-4 py-2.5 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1">
          <label
            htmlFor="fin-dash-year"
            className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            Academic year
          </label>
          <select
            id="fin-dash-year"
            className="cursor-pointer border-0 bg-transparent p-0 text-sm font-medium text-foreground focus:outline-none focus:ring-0"
            value={yearId}
            onChange={(e) => setYearId(e.target.value)}
          >
            <option value="">Select year…</option>
            {years.map((y) => (
              <option key={y.id} value={y.id}>
                {y.label}
              </option>
            ))}
          </select>
        </div>

        <div className="inline-flex items-center gap-2 rounded-xl border border-input bg-background px-4 py-2.5 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1 has-[select:disabled]:opacity-50">
          <label
            htmlFor="fin-dash-term"
            className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground"
          >
            Term
          </label>
          <select
            id="fin-dash-term"
            className="cursor-pointer border-0 bg-transparent p-0 text-sm font-medium text-foreground focus:outline-none focus:ring-0 disabled:cursor-not-allowed"
            value={termId}
            onChange={(e) => setTermId(e.target.value)}
            disabled={!yearId}
          >
            <option value="">Select term…</option>
            {terms.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && (
        <InlineAlert title="Could not load finance dashboard" action={{ label: "Retry", onClick: () => window.location.reload() }}>
          {error}
        </InlineAlert>
      )}

      {referenceError && !error && (
        <InlineAlert title="Could not load academic information" action={{ label: "Retry", onClick: () => window.location.reload() }}>
          {referenceError}
        </InlineAlert>
      )}

      {/* Branded (not bare-text) loading state, matching the admin dashboard
          fix, 2026-08-02: this page is also real server-side aggregation
          (getFinanceDashboard), and `loading` already tracks that fetch's
          genuine pending duration exactly — honest by construction, no
          artificial minimum. Interim mitigation for Neon autosuspend cold
          starts (docs/deferred.md), not a fix for the underlying issue. */}
      {loading && <BrandLoadingInline />}

      {/* Ordered most-fundamental-first: no years at all, then no current
          year, then no terms under the selected year, then no current term.
          Each names the actual blocker instead of asking a bursar to fix it
          from a selector they have no permission to act on. The final branch
          is the original copy — reached only when the school IS configured
          and the user cleared a selector by hand, which is the one case where
          "select a term" is genuinely the right instruction. */}
      {/* A failed academic-years load leaves the page with two empty
          selectors and nothing else — silently blank. Say so instead. As of
          2026-08-21 this is what a bursar actually hits: GET /academic-years
          403s for them (see the service-layer role gate in
          academic-years.service.ts), so this branch is not hypothetical. */}
      {!termId && !loading && !error && !referenceError && yearsLoaded && yearsFailed && (
        <InlineAlert title="Could not load academic years.">
          <p className="font-medium">Could not load academic years.</p>
          <p className="mt-1">
            The finance dashboard needs an academic year and term to show figures. If this keeps
            happening, your account may not have access to academic records — ask your school
            administrator.
          </p>
        </InlineAlert>
      )}

      {!termId && !loading && !error && yearsLoaded && !yearsFailed && (
        <>
          {years.length === 0 ? (
            <AcademicSetupNotice
              message="No academic year has been set up for this school yet."
              canFix={hasPermission(permissions, "academic-year.create")}
            />
          ) : !years.some((y) => y.isCurrent) ? (
            <AcademicSetupNotice
              message="No academic year is marked as current."
              canFix={hasPermission(permissions, "academic-year.update")}
            />
          ) : yearId && termsLoaded && terms.length === 0 ? (
            <AcademicSetupNotice
              message="This academic year has no terms yet."
              canFix={hasPermission(permissions, "term.create")}
            />
          ) : yearId && termsLoaded && !terms.some((t) => t.isCurrent) ? (
            <AcademicSetupNotice
              message="No term is marked as current for this academic year."
              canFix={hasPermission(permissions, "term.update")}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Select an academic year and term to view the finance dashboard.
            </p>
          )}
        </>
      )}

      {dashboard && !loading && (
        <div className="space-y-6 finance-refresh-content">
          {/* KPI row. Every footer below is derived from a field this DTO
              actually returns — the mockup's "Tuition: N1,200 / Levy: N300"
              and "Last recorded: Never" breakdowns have no source in
              FinanceDashboardDto and are NOT invented here. */}
          {/* One column on a phone, matching the admin dashboard. Two columns of
              full naira figures at 430px is what clipped the numerals. */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <StatCard
              label="Total billed"
              value={formatKobo(dashboard.totalInvoiced)}
              icon={<FileText className="h-4 w-4" />}
              footer="Issued, non-cancelled invoices"
            />
            <StatCard
              label="Total collected"
              value={formatKobo(dashboard.totalCollected)}
              icon={<Wallet className="h-4 w-4" />}
              footer={`${dashboard.collectionRatePercent}% of invoiced`}
            />
            <StatCard
              label="Outstanding balance"
              value={formatKobo(dashboard.outstandingBalance)}
              icon={<AlertTriangle className="h-4 w-4" />}
              tone={dashboard.outstandingBalance > 0 ? "warning" : "default"}
              footer={`${dashboard.debtorCount} unpaid invoice${dashboard.debtorCount === 1 ? "" : "s"}`}
            />
            <StatCard
              label="Debtor count"
              value={String(dashboard.debtorCount)}
              icon={<Users className="h-4 w-4" />}
              footer="Invoices with an outstanding balance"
            />
            <StatCard
              label="Total expenses"
              value={formatKobo(dashboard.totalExpenses)}
              icon={<Receipt className="h-4 w-4" />}
              footer="Recorded within this term's dates"
            />
            <StatCard
              label="Net position"
              value={formatKobo(dashboard.netPosition)}
              icon={<Scale className="h-4 w-4" />}
              tone={dashboard.netPosition >= 0 ? "positive" : "negative"}
              footer="Collected minus expenses"
            />
          </div>

          {/* Collection rate meter — a single ratio against a limit. The term
              name moved into the page header, so it is stated once. */}
          <Card>
            <CardContent className="pt-6">
              <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-sm font-medium text-foreground">Collection rate</span>
                <div className="flex flex-wrap items-baseline gap-3">
                  {/* Real destination, real gate: /finance/debtors is the page
                      that actually sends batch reminders (POST
                      /finance/debtors/remind, @Permissions
                      "finance.debtors.remind"). Hidden for anyone who cannot
                      send them rather than 403-ing on arrival. */}
                  {hasPermission(permissions, "finance.debtors.remind") && (
                    <Button asChild size="sm" variant="outline">
                      <Link href="/finance/debtors">
                        <BellRing className="mr-2 h-4 w-4" aria-hidden />
                        Batch reminders
                        {dashboard.debtorCount > 0 && (
                          <span className="ml-1.5 text-muted-foreground">
                            ({dashboard.debtorCount})
                          </span>
                        )}
                      </Link>
                    </Button>
                  )}
                  <span className="font-serif text-2xl font-medium tabular-nums text-foreground sm:text-3xl">
                    {dashboard.collectionRatePercent}%
                  </span>
                </div>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-primary/15">
                <div
                  className="h-full rounded-full bg-primary transition-[width]"
                  style={{ width: `${Math.min(100, Math.max(0, dashboard.collectionRatePercent))}%` }}
                />
              </div>
              {/* Recovered / Outstanding, and where the term stands.
                  Both are DERIVED from fields already on screen —
                  totalCollected, outstandingBalance, and the trajectory's own
                  week buckets. The mockup's "Tuition: N1,200 / Levy: N300"
                  split is still absent for the reason it always was: no field
                  on FinanceDashboardDto carries it, and it is not invented
                  here. The dot colours match the progress bar above so the
                  two read as one figure, not two. */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs">
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="h-2 w-2 rounded-full bg-primary" aria-hidden />
                  Recovered:{" "}
                  <span className="font-medium text-foreground">
                    {formatKobo(dashboard.totalCollected)}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span className="h-2 w-2 rounded-full bg-primary/25" aria-hidden />
                  Outstanding:{" "}
                  <span className="font-medium text-foreground">
                    {formatKobo(dashboard.outstandingBalance)}
                  </span>
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <p className="text-xs text-muted-foreground">
                  {formatKobo(dashboard.totalCollected)} collected of {formatKobo(dashboard.totalInvoiced)} invoiced
                  {billingWindow && <> · {billingWindow.label}</>}
                </p>
                {/* The invoices behind these aggregates. Gated on the same
                    permission the invoice list itself requires, so this is
                    never a link to a 403.

                    Filtered to the term these figures are for. The invoice
                    list only accepts the ids if they are this school's, and a
                    linked term filters the list without ever pre-selecting
                    the term for invoice GENERATION — see
                    lib/finance/ledger-deep-link.ts. That matters here in
                    particular: this page defaults its term to the current
                    one, so the linked term is often exactly that default. */}
                {hasPermission(permissions, "invoice.read") && yearId && termId && (
                  <Link
                    href={ledgerDeepLinkHref(yearId, termId)}
                    className="text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80 print:hidden"
                  >
                    Detailed ledger view <span aria-hidden>→</span>
                  </Link>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Pay by transfer — rendered only when the school has filled in
              all three bank fields AND switched them on. resolveSchoolBankDetails
              is the single source of that rule, shared with the settings
              preview, the reminder message and the parent portal (applied
              server-side there) so they cannot disagree. */}
          {bankDetails && (
            <Card>
              <CardContent className="pt-6">
                <h2 className="mb-1 font-serif text-lg font-medium text-foreground">
                  Pay by transfer
                </h2>
                <p className="mb-3 text-xs text-muted-foreground">
                  Shown to parents in the parent portal beside any unpaid
                  invoice, and included in the payment reminders you send.
                </p>
                <div className="text-sm">
                  <p className="font-medium text-foreground">{bankDetails.bankAccountName}</p>
                  <p className="tabular-nums text-foreground">{bankDetails.bankAccountNumber}</p>
                  <p className="text-muted-foreground">{bankDetails.bankName}</p>
                </div>
              </CardContent>
            </Card>
          )}

          {trajectory?.unappliedCashCollected !== undefined && trajectory.unappliedCashCollected > 0 && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 rounded-xl border bg-card px-4 py-3 text-sm">
              <div><p className="font-semibold">Unapplied funds</p><p className="text-muted-foreground">Received funds awaiting allocation for invoices in the selected term.</p></div>
              <strong className="tabular-nums" data-finance-balance="outstanding">{formatKobo(trajectory.unappliedCashCollected)}</strong>
            </div>
          )}

          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 2xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] 2xl:items-start">
            {/* Revenue trajectory — how the term's collections built over
                time. Weeks that have not happened yet render as a shaded
                "not yet" region, never as zero.

                The Card is rendered UNCONDITIONALLY and switches on its own
                three states. Previously the whole section was behind
                `{trajectory && ...}`, so a failed fetch removed it from the page
                with no message — indistinguishable from a feature that was never
                built. The heading stays put; only its contents change. */}
            <Card className="min-w-0" data-finance-measure>
              <CardContent className="min-w-0 px-4 pt-6 sm:px-6">
                <h2 className="mb-4 font-serif text-lg font-medium text-foreground">
                  Revenue trajectory
                </h2>
                {trajectoryError ? (
                  <InlineAlert
                    title="Could not load the revenue trajectory"
                    action={{ label: "Retry", onClick: () => loadTrajectory(termId) }}
                  >
                    {trajectoryError}
                  </InlineAlert>
                ) : trajectory ? (
                  <RevenueTrajectoryChart data={trajectory} />
                ) : (
                  <p className="text-sm text-muted-foreground">Loading the trajectory for this term…</p>
                )}
              </CardContent>
            </Card>

            {/* Collection by class level — the SAME component and the same
                server-side builder the admin dashboard uses, including the
                "Unassigned" bucket that makes these rows sum to the totals.
                Its own endpoint, not a wider FinanceDashboardDto: that DTO's
                key set is pinned because staff mobile consumes it. */}
            <Card className="min-w-0" data-finance-measure>
              <CardContent className="min-w-0 px-4 pt-6 sm:px-6">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-serif text-lg font-medium text-foreground">
                    Collection by class level
                  </h2>
                  {byLevel && byLevel.groups.length > 0 && hasPermission(permissions, "export.table") && (
                    <div className="print:hidden">
                      <ListExportMenu
                        title="Collection by class level"
                        csvFilename="collection-by-class-level.csv"
                        columns={BY_LEVEL_EXPORT_COLUMNS}
                        getRows={() => byLevel.groups}
                      />
                    </div>
                  )}
                </div>
                {byLevelError ? (
                  <InlineAlert
                    title="Could not load collection by class level"
                    action={{ label: "Retry", onClick: () => loadByLevel(termId) }}
                  >
                    {byLevelError}
                  </InlineAlert>
                ) : byLevel ? (
                  <CollectionByLevel groups={byLevel.groups} />
                ) : (
                  <p className="text-sm text-muted-foreground">Loading the class-level breakdown…</p>
                )}
              </CardContent>
            </Card>
          </div>

        </div>
      )}
    </div>
  );
}
