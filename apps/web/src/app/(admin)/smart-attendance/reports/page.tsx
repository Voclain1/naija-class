"use client";

/**
 * Smart Attendance — reports.
 * Range queries are capped at 31 days server-side; we validate the same
 * bound here so admins get a clear message instead of a raw rejection.
 * Report rows are named (contract 1.2 POST /read/reports); CSV export is
 * the complete server-rendered file for the range (POST /read/exports/*),
 * refused over 10,000 rows with a narrow-the-scope message.
 */

import { useMemo, useState, type FormEvent } from "react";
import { Download, Loader2, Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  BoundedNote,
  DayTable,
  EmptyNote,
  ErrorState,
  Field,
  FormStatus,
  LoadingState,
  Panel,
  SmartAttendanceShell,
  StatCard,
  Toggle,
  errMsg,
  selectCls,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import {
  downloadDaysCsv,
  downloadEventsCsv,
  queryReport,
} from "@/lib/smart-attendance/smart-attendance-api";
import { formatMinutes, todayLagos } from "@/lib/smart-attendance/logic";

const MAX_RANGE_DAYS = 31;

function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) return Number.NaN;
  return Math.round((end - start) / 86_400_000) + 1;
}

interface TrendPoint {
  day: string;
  present: number;
  late: number;
}

export default function SmartAttendanceReportsPage() {
  const today = todayLagos();
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [kind, setKind] = useState<"" | "STUDENT" | "STAFF">("");
  const [exceptionsOnly, setExceptionsOnly] = useState(false);
  const [submitted, setSubmitted] = useState<{
    from: string;
    to: string;
    kind: "" | "STUDENT" | "STAFF";
    exceptionsOnly: boolean;
  } | null>(null);
  const [status, setStatus] = useState<FormStatusState>(null);
  const [exporting, setExporting] = useState<"report" | "events" | null>(null);

  const rangeDays = daysBetween(from, to);
  const rangeError =
    Number.isNaN(rangeDays) || rangeDays < 1
      ? "Pick a valid date range — the end date must be on or after the start date."
      : rangeDays > MAX_RANGE_DAYS
        ? `Reports cover at most ${MAX_RANGE_DAYS} days at a time. This range is ${rangeDays} days — split it into monthly runs.`
        : null;

  const report = useAsync(async () => {
    if (!submitted) return null;
    return queryReport({
      limit: 100,
      offset: 0,
      from: submitted.from,
      to: submitted.to,
      ...(submitted.kind ? { kind: submitted.kind } : {}),
      exceptionsOnly: submitted.exceptionsOnly,
    });
  }, [submitted]);

  const rows = useMemo(() => report.data?.data ?? [], [report.data]);
  const trends = useMemo<TrendPoint[]>(
    () =>
      (report.data?.trends ?? []).map((point) => ({
        day: point.schoolDay,
        present: point.present,
        late: point.late,
      })),
    [report.data],
  );
  const totals = report.data?.pageTotals;
  const hasMore = report.data?.hasMore ?? false;
  const maxPresent = Math.max(1, ...trends.map((t) => t.present));

  function run(event: FormEvent) {
    event.preventDefault();
    if (rangeError) {
      setStatus({ kind: "error", text: rangeError });
      return;
    }
    setStatus(null);
    setSubmitted({ from, to, kind, exceptionsOnly });
  }

  async function exportCsv(which: "report" | "events") {
    if (rangeError) {
      setStatus({ kind: "error", text: rangeError });
      return;
    }
    setExporting(which);
    setStatus(null);
    try {
      const query = {
        from,
        to,
        ...(kind ? { kind } : {}),
        exceptionsOnly,
      };
      if (which === "report") {
        await downloadDaysCsv(query);
        setStatus({
          kind: "ok",
          text: `Day-rows CSV downloaded for ${from} to ${to} — the complete matching range, names included.`,
        });
      } else {
        await downloadEventsCsv({ from, to, ...(kind ? { kind } : {}) });
        setStatus({
          kind: "ok",
          text: `Events CSV downloaded for ${from} to ${to} — the complete matching range, names included.`,
        });
      }
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setExporting(null);
    }
  }

  return (
    <SmartAttendanceShell
      active="reports"
      title="Reports"
      subtitle="Attendance over a date range — presence, lateness and exceptions, with CSV export for the office file."
    >
      <Panel
        title="Report range"
        description={`Up to ${MAX_RANGE_DAYS} days per run. CSV downloads cover the complete matching range (up to 10,000 rows); longer history is exported month by month.`}
      >
        <form onSubmit={run} className="flex min-w-0 flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="From" htmlFor="report-from">
              <Input id="report-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} required />
            </Field>
            <Field label="To" htmlFor="report-to">
              <Input id="report-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} required />
            </Field>
            <Field label="Person type" htmlFor="report-kind">
              <select
                id="report-kind"
                className={selectCls}
                value={kind}
                onChange={(e) => setKind(e.target.value as "" | "STUDENT" | "STAFF")}
              >
                <option value="">Students and staff</option>
                <option value="STUDENT">Students only</option>
                <option value="STAFF">Staff only</option>
              </select>
            </Field>
          </div>
          <Toggle
            label="Exceptions only"
            description="Only days flagged for review or missing a check-out."
            checked={exceptionsOnly}
            onChange={setExceptionsOnly}
          />
          {rangeError && from && to ? (
            <p role="alert" className="text-sm text-rose-700 dark:text-rose-400">{rangeError}</p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {Number.isNaN(rangeDays) ? "" : `${rangeDays} day${rangeDays === 1 ? "" : "s"} selected.`}
            </p>
          )}
          <FormStatus status={status} />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={Boolean(rangeError) || report.loading}>
              {report.loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Play className="h-4 w-4" aria-hidden />}
              {report.loading ? "Running…" : "Run report"}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(rangeError) || exporting !== null}
              onClick={() => exportCsv("report")}
            >
              {exporting === "report" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Download className="h-4 w-4" aria-hidden />}
              Export day rows CSV
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={Boolean(rangeError) || exporting !== null}
              onClick={() => exportCsv("events")}
            >
              {exporting === "events" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Download className="h-4 w-4" aria-hidden />}
              Export events CSV
            </Button>
          </div>
        </form>
      </Panel>

      {!submitted ? (
        <EmptyNote
          title="No report run yet"
          body="Pick a range and run the report. Nothing is fetched until you ask, so opening this page never loads a month of gate history by accident."
        />
      ) : report.loading && !report.data ? (
        <LoadingState label="Running report…" />
      ) : report.error && !report.data ? (
        <ErrorState error={report.error} onRetry={report.reload} />
      ) : report.data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label="Day rows"
              value={rows.length}
              hint={hasMore ? "Bounded page — more rows exist" : "In this report"}
              tone="emerald"
            />
            <StatCard
              label="Late"
              value={totals?.lateVisits ?? rows.filter((r) => (r.lateMinutes ?? 0) > 0).length}
              hint="Late visits on this page (page total)"
              tone="gold"
            />
            <StatCard
              label="Missing check-out"
              value={totals?.missingCheckouts ?? rows.filter((r) => r.missingCheckout).length}
              hint="On this page (page total)"
              tone="rose"
            />
            <StatCard
              label="Review required"
              value={rows.filter((r) => r.reviewRequired).length}
              hint="Days flagged for a human"
              tone="sky"
            />
          </div>

          {trends.length > 0 ? (
            <Panel title="Daily trend" description="Present per day, with late arrivals marked in gold.">
              <ul className="flex min-w-0 flex-col gap-2" aria-label="Daily presence trend">
                {trends.map((point) => (
                  <li key={point.day} className="grid min-w-0 grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-3 text-sm">
                    <span className="tabular-nums text-muted-foreground">{point.day}</span>
                    <span
                      className="relative h-4 min-w-0 overflow-hidden rounded-full bg-stone-100 dark:bg-stone-800"
                      role="img"
                      aria-label={`${point.day}: ${point.present} present, ${point.late} late`}
                    >
                      <span
                        className="absolute inset-y-0 left-0 rounded-full bg-emerald-600"
                        style={{ width: `${Math.round((point.present / maxPresent) * 100)}%` }}
                      />
                      {point.late > 0 ? (
                        <span
                          className="absolute inset-y-0 left-0 rounded-full bg-amber-400"
                          style={{ width: `${Math.round((point.late / maxPresent) * 100)}%` }}
                        />
                      ) : null}
                    </span>
                    <span className="tabular-nums">
                      {point.present} present
                      {point.late > 0 ? <span className="text-amber-700 dark:text-amber-400"> · {point.late} late</span> : null}
                    </span>
                  </li>
                ))}
              </ul>
            </Panel>
          ) : null}

          <Panel
            title="Day rows"
            description={`Bounded page for ${submitted.from} to ${submitted.to}${submitted.exceptionsOnly ? ", exceptions only" : ""}. Average completed time on this page: ${
              rows.length
                ? formatMinutes(
                    Math.round(
                      rows.reduce((sum, r) => sum + (r.completedMinutes ?? 0), 0) / rows.length,
                    ),
                  )
                : "—"
            }.`}
          >
            {rows.length === 0 ? (
              <EmptyNote
                title="No rows in this report"
                body="No day records match the range and filters. Check the policy was enabled and stations were scanning on those days."
              />
            ) : (
              <div className="flex min-w-0 flex-col gap-3">
                <DayTable days={rows} caption="Report day rows" />
                <BoundedNote shown={rows.length} hasMore={hasMore} noun="day rows" />
              </div>
            )}
          </Panel>
        </>
      ) : null}
    </SmartAttendanceShell>
  );
}
