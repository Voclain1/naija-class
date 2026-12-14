"use client";

/**
 * Smart Attendance — shared admin workspace shell and building blocks.
 *
 * Every Smart Attendance admin page composes from here so the twelve
 * surfaces read as one product: same hero, same tab rail, same tables,
 * same loading / empty / error language.
 *
 * Data honesty rules baked into these components:
 *  - Contract 1.2 read rows carry a server-joined `person` identity
 *    (display name, class level/arm, staff roles). We show the name with
 *    its context; when the server cannot name someone we fall back to a
 *    short holder reference (full id on hover / title) rather than firing
 *    unbounded per-row joins.
 *  - Lists are bounded pages. Where a page is capped we label it as such
 *    ("first 100", "more available") instead of implying a whole-school
 *    total we did not fetch.
 *  - Web offline capture is disabled. Nothing here queues scans in the
 *    browser; copy says that plainly wherever it matters.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CalendarClock,
  ClipboardList,
  Fingerprint,
  GraduationCap,
  Inbox,
  LayoutDashboard,
  Loader2,
  Radio,
  RefreshCw,
  Search,
  ScanLine,
  Settings2,
  ShieldCheck,
  Smartphone,
  TriangleAlert,
  Users,
  BarChart3,
} from "lucide-react";
import type {
  NamedPresenceDay,
  NamedPresenceEvent,
  PresenceOperatorDto,
  PresenceReadIdentity,
} from "@school-kit/types";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/api-client";
import {
  correctEvent,
  listDays as apiListDays,
  listEvents as apiListEvents,
  listOperators,
} from "@/lib/smart-attendance/smart-attendance-api";
import {
  formatMinutes,
  formatTimeLagos,
  matchesPersonSearch,
  outcomeLabel,
  personContext,
  personLabel,
  shortHolderId,
  todayLagos,
} from "@/lib/smart-attendance/logic";

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

export function errMsg(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong. Please try again.";
}

export function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409;
}

/** Read a field from a DTO whose exact extension shape is still settling. */
export function pick<T = unknown>(
  record: unknown,
  ...keys: string[]
): T | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const obj = record as Record<string, unknown>;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key] as T;
  }
  return undefined;
}

/** Normalise "array | { data: [] } | { items: [] }" list payloads. */
export function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  const inner = pick<unknown>(value, "data", "items", "rows", "results");
  return Array.isArray(inner) ? (inner as T[]) : [];
}

export function minutesToHHMM(total: number | null | undefined): string {
  if (total === null || total === undefined || Number.isNaN(total)) return "";
  const clamped = Math.max(0, Math.min(1439, Math.round(total)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function hhmmToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

export const WEEKDAYS: { value: number; short: string; long: string }[] = [
  { value: 1, short: "Mon", long: "Monday" },
  { value: 2, short: "Tue", long: "Tuesday" },
  { value: 3, short: "Wed", long: "Wednesday" },
  { value: 4, short: "Thu", long: "Thursday" },
  { value: 5, short: "Fri", long: "Friday" },
  { value: 6, short: "Sat", long: "Saturday" },
  { value: 7, short: "Sun", long: "Sunday" },
];

export const selectCls =
  "min-h-10 w-full min-w-0 rounded-xl border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

/* ------------------------------------------------------------------ */
/* Async state hook                                                    */
/* ------------------------------------------------------------------ */

export interface AsyncState<T> {
  data: T | null;
  error: unknown;
  loading: boolean;
  reload: () => void;
  setData: (next: T | null) => void;
}

/**
 * Minimal fetch-on-mount / fetch-on-deps hook with stale-response guard.
 * Session expiry is handled globally by the auth layer (401 event), so
 * pages only render the error they are given.
 */
export function useAsync<T>(
  fetcher: () => Promise<T>,
  deps: readonly unknown[],
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetcherRef
      .current()
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  return { data, error, loading, reload, setData };
}

/* ------------------------------------------------------------------ */
/* Shell                                                               */
/* ------------------------------------------------------------------ */

export type SmartAttendanceTab =
  | "overview"
  | "students"
  | "staff"
  | "events"
  | "exceptions"
  | "stations"
  | "policy"
  | "reports"
  | "devices"
  | "schedules"
  | "reviews"
  | "settings";

const TABS: { key: SmartAttendanceTab; label: string; href: string; icon: ReactNode }[] = [
  { key: "overview", label: "Overview", href: "/smart-attendance", icon: <LayoutDashboard className="h-4 w-4" aria-hidden /> },
  { key: "students", label: "Students", href: "/smart-attendance/students", icon: <GraduationCap className="h-4 w-4" aria-hidden /> },
  { key: "staff", label: "Staff", href: "/smart-attendance/staff", icon: <Users className="h-4 w-4" aria-hidden /> },
  { key: "events", label: "Events", href: "/smart-attendance/events", icon: <ClipboardList className="h-4 w-4" aria-hidden /> },
  { key: "exceptions", label: "Exceptions", href: "/smart-attendance/exceptions", icon: <TriangleAlert className="h-4 w-4" aria-hidden /> },
  { key: "stations", label: "Stations", href: "/smart-attendance/stations", icon: <ScanLine className="h-4 w-4" aria-hidden /> },
  { key: "policy", label: "Policy", href: "/smart-attendance/policy", icon: <ShieldCheck className="h-4 w-4" aria-hidden /> },
  { key: "reports", label: "Reports", href: "/smart-attendance/reports", icon: <BarChart3 className="h-4 w-4" aria-hidden /> },
  { key: "devices", label: "Devices", href: "/smart-attendance/devices", icon: <Smartphone className="h-4 w-4" aria-hidden /> },
  { key: "schedules", label: "Schedules", href: "/smart-attendance/schedules", icon: <CalendarClock className="h-4 w-4" aria-hidden /> },
  { key: "reviews", label: "Reviews", href: "/smart-attendance/reviews", icon: <Inbox className="h-4 w-4" aria-hidden /> },
  { key: "settings", label: "Settings", href: "/smart-attendance/settings", icon: <Settings2 className="h-4 w-4" aria-hidden /> },
];

export function SmartAttendanceShell({
  active,
  title,
  subtitle,
  actions,
  children,
}: {
  active: SmartAttendanceTab;
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-5">
      {/* Hero — emerald field, gold rule, paper text. Colour is structure
          here, not decoration: this is the gate, the front of the school. */}
      <header className="relative min-w-0 overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-900 via-emerald-800 to-teal-800 text-emerald-50 shadow-md dark:from-emerald-950 dark:via-emerald-900 dark:to-teal-950">
        <div
          aria-hidden
          className="pointer-events-none absolute -right-16 -top-24 h-64 w-64 rounded-full bg-amber-400/20 blur-3xl"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute -bottom-28 left-1/3 h-56 w-56 rounded-full bg-emerald-300/10 blur-3xl"
        />
        <div className="relative flex flex-col gap-4 p-5 sm:p-7">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.18em] text-amber-300">
                <Fingerprint className="h-4 w-4" aria-hidden />
                Smart Attendance
              </p>
              <h1 className="mt-2 text-2xl font-bold tracking-tight sm:text-3xl">
                {title}
              </h1>
              {subtitle ? (
                <p className="mt-1 max-w-2xl text-sm leading-relaxed text-emerald-100/90">
                  {subtitle}
                </p>
              ) : null}
            </div>
            {actions ? (
              <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
            ) : null}
          </div>

          <nav aria-label="Smart Attendance sections" className="-mb-1 min-w-0">
            <ul className="flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:thin]">
              {TABS.map((tab) => {
                const isActive = tab.key === active;
                return (
                  <li key={tab.key} className="shrink-0">
                    <Link
                      href={tab.href}
                      aria-current={isActive ? "page" : undefined}
                      className={
                        isActive
                          ? "inline-flex items-center gap-1.5 rounded-full bg-amber-400 px-3.5 py-2 text-sm font-semibold text-emerald-950 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200 focus-visible:ring-offset-2 focus-visible:ring-offset-emerald-900"
                          : "inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3.5 py-2 text-sm font-medium text-emerald-50 ring-1 ring-inset ring-white/15 transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200 focus-visible:ring-offset-2 focus-visible:ring-offset-emerald-900"
                      }
                    >
                      {tab.icon}
                      {tab.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
        </div>
        <div aria-hidden className="h-1 bg-gradient-to-r from-amber-400 via-amber-300 to-emerald-400" />
      </header>

      <div className="flex min-w-0 flex-col gap-5">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Cards, stats, state views                                           */
/* ------------------------------------------------------------------ */

export function Panel({
  title,
  description,
  actions,
  children,
  className = "",
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={`min-w-0 rounded-2xl border border-border/80 bg-card shadow-sm ${className}`}
    >
      {title || actions ? (
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            {title ? <h2 className="text-base font-semibold tracking-tight">{title}</h2> : null}
            {description ? (
              <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
            ) : null}
          </div>
          {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className="min-w-0 px-4 py-4 sm:px-5">{children}</div>
    </section>
  );
}

const STAT_TONES = {
  emerald: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
  gold: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
  rose: "bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300",
  sky: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
  stone: "bg-stone-200/70 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
} as const;

export function StatCard({
  label,
  value,
  hint,
  tone = "emerald",
  icon,
  href,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: keyof typeof STAT_TONES;
  icon?: ReactNode;
  href?: string;
}) {
  const body = (
    <div className="flex h-full min-w-0 flex-col gap-1 rounded-2xl border border-border/80 bg-card p-4 shadow-sm transition-colors hover:border-emerald-600/40">
      <span className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {label}
        </span>
        {icon ? (
          <span className={`rounded-lg p-1.5 ${STAT_TONES[tone]}`} aria-hidden>
            {icon}
          </span>
        ) : null}
      </span>
      <span className="text-3xl font-bold tabular-nums tracking-tight">{value}</span>
      {hint ? <span className="text-xs leading-relaxed text-muted-foreground">{hint}</span> : null}
    </div>
  );
  return href ? (
    <Link
      href={href}
      className="block min-w-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {body}
    </Link>
  ) : (
    body
  );
}

export function LoadingState({ label = "Loading attendance…" }: { label?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border bg-card px-4 py-10 text-center"
    >
      <Loader2 className="h-6 w-6 animate-spin text-emerald-700 dark:text-emerald-400" aria-hidden />
      <p className="text-sm text-muted-foreground">{label}</p>
    </div>
  );
}

export function ErrorState({
  error,
  onRetry,
  title = "Could not load this",
}: {
  error: unknown;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-center gap-2 rounded-2xl border border-rose-300/70 bg-rose-50 px-4 py-8 text-center dark:border-rose-900 dark:bg-rose-950/40"
    >
      <AlertTriangle className="h-6 w-6 text-rose-600 dark:text-rose-400" aria-hidden />
      <p className="font-medium">{title}</p>
      <p className="max-w-prose text-sm text-muted-foreground">{errMsg(error)}</p>
      {onRetry ? (
        <Button type="button" variant="outline" size="sm" onClick={onRetry} className="mt-1">
          <RefreshCw className="h-4 w-4" aria-hidden /> Try again
        </Button>
      ) : null}
    </div>
  );
}

export function EmptyNote({
  title,
  body,
  action,
}: {
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border bg-stone-50 px-4 py-8 text-center dark:bg-stone-900/40">
      <Radio className="h-6 w-6 text-muted-foreground" aria-hidden />
      <p className="font-medium">{title}</p>
      <p className="max-w-prose text-sm text-muted-foreground">{body}</p>
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

/** Honest labelling for a capped page of results. */
export function BoundedNote({
  shown,
  hasMore,
  noun = "records",
}: {
  shown: number;
  hasMore?: boolean;
  noun?: string;
}) {
  return (
    <p className="text-xs leading-relaxed text-muted-foreground" role="note">
      Showing {shown} {noun}
      {hasMore
        ? " — this is a bounded page and more exist. Narrow the filters or page forward to see the rest; counts on this page cover only what is shown."
        : "."}{" "}
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Badges and references                                               */
/* ------------------------------------------------------------------ */

export function HolderRef({
  kind,
  holderId,
}: {
  kind?: string | null;
  holderId: string;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {kind ? (
        <Badge variant={kind === "STAFF" ? "secondary" : "muted"} className="shrink-0">
          {kind === "STAFF" ? "Staff" : kind === "STUDENT" ? "Student" : kind}
        </Badge>
      ) : null}
      <code
        title={holderId}
        className="truncate rounded-md bg-stone-100 px-1.5 py-0.5 font-mono text-xs text-stone-700 dark:bg-stone-800 dark:text-stone-200"
      >
        {shortHolderId(holderId)}
      </code>
    </span>
  );
}

/** Named person cell: display name + class/role context, reference fallback. */
export function PersonRef({
  kind,
  holderId,
  person,
}: {
  kind?: string | null;
  holderId: string;
  person?: PresenceReadIdentity | null;
}) {
  const context = personContext(person);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {kind ? (
        <Badge variant={kind === "STAFF" ? "secondary" : "muted"} className="shrink-0">
          {kind === "STAFF" ? "Staff" : kind === "STUDENT" ? "Student" : kind}
        </Badge>
      ) : null}
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium" title={holderId}>
          {personLabel(person, holderId)}
        </span>
        {context ? (
          <span className="truncate text-xs text-muted-foreground">{context}</span>
        ) : null}
      </span>
    </span>
  );
}

export function OutcomeBadge({ outcome }: { outcome: string }) {
  const variant =
    outcome === "RECORDED" || outcome === "ACCEPTED"
      ? "success"
      : outcome === "ALREADY_IN" || outcome === "NO_OPEN_VISIT"
        ? "warning"
        : outcome === "VOIDED" || outcome === "REJECTED"
          ? "destructive"
          : "muted";
  return <Badge variant={variant}>{outcomeLabel(outcome)}</Badge>;
}

export function DirectionBadge({ direction }: { direction?: string | null }) {
  if (!direction) return <span className="text-muted-foreground">—</span>;
  return (
    <Badge variant={direction === "IN" ? "success" : "secondary"}>
      {direction === "IN" ? "In" : direction === "OUT" ? "Out" : direction}
    </Badge>
  );
}

/* ------------------------------------------------------------------ */
/* Tables                                                              */
/* ------------------------------------------------------------------ */

const thCls =
  "whitespace-nowrap px-3 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground";
const tdCls = "whitespace-nowrap px-3 py-2.5 align-middle";

export function DayTable({
  days,
  onSelect,
  selectedHolderId,
  caption = "Attendance days",
}: {
  days: NamedPresenceDay[];
  onSelect?: (day: NamedPresenceDay) => void;
  selectedHolderId?: string | null;
  caption?: string;
}) {
  return (
    <div className="relative min-w-0 overflow-x-auto rounded-xl border border-border/70">
      <table className="w-full border-collapse text-sm" aria-label={caption}>
        <thead className="bg-stone-50 dark:bg-stone-900/60">
          <tr>
            <th scope="col" className={thCls}>Person</th>
            <th scope="col" className={thCls}>Day</th>
            <th scope="col" className={thCls}>First in</th>
            <th scope="col" className={thCls}>Last out</th>
            <th scope="col" className={thCls}>On site</th>
            <th scope="col" className={thCls}>Late</th>
            <th scope="col" className={thCls}>Flags</th>
            {onSelect ? <th scope="col" className={thCls}><span className="sr-only">Open</span></th> : null}
          </tr>
        </thead>
        <tbody>
          {days.map((day) => {
            const selected = selectedHolderId === day.holderId;
            return (
              <tr
                key={`${day.holderKind}:${day.holderId}:${day.schoolDay}`}
                className={`border-t border-border/60 ${selected ? "bg-emerald-50 dark:bg-emerald-950/40" : ""}`}
                aria-selected={onSelect ? selected : undefined}
              >
                <td className={tdCls}>
                  <PersonRef kind={day.holderKind} holderId={day.holderId} person={day.person} />
                </td>
                <td className={`${tdCls} tabular-nums`}>{day.schoolDay}</td>
                <td className={`${tdCls} tabular-nums`}>
                  {day.firstIn ? formatTimeLagos(day.firstIn) : "—"}
                </td>
                <td className={`${tdCls} tabular-nums`}>
                  {day.lastOut ? (
                    formatTimeLagos(day.lastOut)
                  ) : day.openSince ? (
                    <span className="font-medium text-emerald-700 dark:text-emerald-400">
                      Still in since {formatTimeLagos(day.openSince)}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
                <td className={`${tdCls} tabular-nums`}>
                  {day.completedMinutes != null ? formatMinutes(day.completedMinutes) : "—"}
                </td>
                <td className={`${tdCls} tabular-nums`}>
                  {day.lateMinutes != null && day.lateMinutes > 0 ? (
                    <span className="font-medium text-amber-700 dark:text-amber-400">
                      {formatMinutes(day.lateMinutes)}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
                <td className={tdCls}>
                  <span className="flex flex-wrap gap-1">
                    {day.missingCheckout ? <Badge variant="warning">No check-out</Badge> : null}
                    {day.reviewRequired ? <Badge variant="destructive">Review</Badge> : null}
                    {!day.missingCheckout && !day.reviewRequired ? (
                      <span className="text-muted-foreground">—</span>
                    ) : null}
                  </span>
                </td>
                {onSelect ? (
                  <td className={tdCls}>
                    <Button
                      type="button"
                      size="sm"
                      variant={selected ? "default" : "outline"}
                      onClick={() => onSelect(day)}
                      aria-label={`View detail for ${personLabel(day.person, day.holderId)}`}
                    >
                      {selected ? "Viewing" : "View"}
                    </Button>
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function eventField(event: NamedPresenceEvent, ...keys: string[]): string | undefined {
  const value = pick<unknown>(event, ...keys);
  return value === undefined ? undefined : String(value);
}

export function EventTable({
  events,
  renderAction,
  caption = "Attendance events",
}: {
  events: NamedPresenceEvent[];
  renderAction?: (event: NamedPresenceEvent) => ReactNode;
  caption?: string;
}) {
  return (
    <div className="relative min-w-0 overflow-x-auto rounded-xl border border-border/70">
      <table className="w-full border-collapse text-sm" aria-label={caption}>
        <thead className="bg-stone-50 dark:bg-stone-900/60">
          <tr>
            <th scope="col" className={thCls}>Captured</th>
            <th scope="col" className={thCls}>Person</th>
            <th scope="col" className={thCls}>Direction</th>
            <th scope="col" className={thCls}>Outcome</th>
            <th scope="col" className={thCls}>Station</th>
            <th scope="col" className={thCls}>Recorded by</th>
            {renderAction ? <th scope="col" className={thCls}><span className="sr-only">Actions</span></th> : null}
          </tr>
        </thead>
        <tbody>
          {events.map((event, index) => {
            const id = eventField(event, "id") ?? `row-${index}`;
            const capturedAt = eventField(event, "capturedAt", "occurredAt", "createdAt");
            const holderId = eventField(event, "holderId") ?? "";
            const stationId = eventField(event, "stationId");
            return (
              <tr key={id} className="border-t border-border/60">
                <td className={`${tdCls} tabular-nums`}>
                  {capturedAt ? formatTimeLagos(capturedAt) : "—"}
                </td>
                <td className={tdCls}>
                  {holderId ? (
                    <PersonRef
                      kind={eventField(event, "holderKind")}
                      holderId={holderId}
                      person={event.person}
                    />
                  ) : (
                    <span className="text-muted-foreground">Unmatched credential</span>
                  )}
                </td>
                <td className={tdCls}>
                  <DirectionBadge direction={eventField(event, "action", "direction")} />
                </td>
                <td className={tdCls}>
                  <OutcomeBadge outcome={eventField(event, "outcome") ?? "UNKNOWN"} />
                </td>
                <td className={tdCls}>
                  {stationId ? (
                    <code title={stationId} className="font-mono text-xs text-muted-foreground">
                      {shortHolderId(stationId)}
                    </code>
                  ) : (
                    "—"
                  )}
                </td>
                <td className={tdCls}>
                  {event.actorDisplayName ?? <span className="text-muted-foreground">—</span>}
                </td>
                {renderAction ? <td className={tdCls}>{renderAction(event)}</td> : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Form pieces                                                         */
/* ------------------------------------------------------------------ */

export function Field({
  label,
  hint,
  htmlFor,
  children,
  className = "",
}: {
  label: string;
  hint?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint ? <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function Toggle({
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-start justify-between gap-4 rounded-xl border border-border/70 bg-stone-50 px-4 py-3 dark:bg-stone-900/40">
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {description ? (
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${
          checked ? "bg-emerald-600" : "bg-stone-300 dark:bg-stone-700"
        }`}
      >
        <span
          aria-hidden
          className={`absolute top-0.5 h-6 w-6 rounded-full bg-white shadow transition-all ${
            checked ? "left-[1.375rem]" : "left-0.5"
          }`}
        />
      </button>
    </div>
  );
}

export function WeekdayPicker({
  value,
  onChange,
  disabled,
  legend = "School days",
}: {
  value: number[];
  onChange: (next: number[]) => void;
  disabled?: boolean;
  legend?: string;
}) {
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={legend}>
        {WEEKDAYS.map((day) => {
          const selected = value.includes(day.value);
          return (
            <button
              key={day.value}
              type="button"
              aria-pressed={selected}
              aria-label={day.long}
              disabled={disabled}
              onClick={() =>
                onChange(
                  selected
                    ? value.filter((v) => v !== day.value)
                    : [...value, day.value].sort((a, b) => a - b),
                )
              }
              className={`min-h-10 rounded-full px-3.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${
                selected
                  ? "bg-emerald-700 text-white shadow-sm dark:bg-emerald-600"
                  : "bg-stone-100 text-stone-700 ring-1 ring-inset ring-stone-200 hover:bg-stone-200 dark:bg-stone-800 dark:text-stone-200 dark:ring-stone-700"
              }`}
            >
              {day.short}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/** Inline success / failure line for form submissions. */
export function FormStatus({
  status,
}: {
  status: { kind: "ok" | "error"; text: string } | null;
}) {
  if (!status) return null;
  return (
    <p
      role={status.kind === "error" ? "alert" : "status"}
      className={`rounded-xl px-3.5 py-2.5 text-sm ${
        status.kind === "ok"
          ? "bg-emerald-50 text-emerald-800 ring-1 ring-inset ring-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-200 dark:ring-emerald-900"
          : "bg-rose-50 text-rose-800 ring-1 ring-inset ring-rose-200 dark:bg-rose-950/50 dark:text-rose-200 dark:ring-rose-900"
      }`}
    >
      {status.text}
    </p>
  );
}

export type FormStatusState = { kind: "ok" | "error"; text: string } | null;

/* ------------------------------------------------------------------ */
/* Correction form (shared by Events + Exceptions)                     */
/* ------------------------------------------------------------------ */

export function CorrectionForm({
  eventId,
  onDone,
  onCancel,
}: {
  eventId: string;
  onDone: () => void;
  onCancel?: () => void;
}) {
  const [action, setAction] = useState<"VOID" | "IN" | "OUT">("VOID");
  const [reason, setReason] = useState<"MISSED_SCAN"|"WRONG_DIRECTION"|"WRONG_HOLDER"|"DUPLICATE"|"VERIFIED_REGISTER">("MISSED_SCAN");
  const [capturedAt, setCapturedAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FormStatusState>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (action !== "VOID" && !capturedAt) {
      setStatus({ kind: "error", text: "Give the verified time for a replacement check-in or check-out." });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await correctEvent(eventId, {
        id: crypto.randomUUID(),
        action,
        reason,
        ...(action !== "VOID" && capturedAt
          ? { capturedAt: new Date(capturedAt).toISOString() }
          : {}),
      });
      setStatus({ kind: "ok", text: "Correction recorded." });
      onDone();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  const idPrefix = `correction-${eventId.slice(0, 8)}`;
  return (
    <form
      onSubmit={submit}
      aria-label={`Correct event ${shortHolderId(eventId)}`}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-amber-300/70 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950/30"
    >
      <p className="text-sm font-semibold">
        Correct this event{" "}
        <code className="font-mono text-xs font-normal text-muted-foreground">
          {shortHolderId(eventId)}
        </code>
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Action" htmlFor={`${idPrefix}-action`}>
          <select
            id={`${idPrefix}-action`}
            className={selectCls}
            value={action}
            onChange={(e) => setAction(e.target.value as "VOID" | "IN" | "OUT")}
            disabled={busy}
          >
            <option value="VOID">Void this event</option>
            <option value="IN">Record a check-in instead</option>
            <option value="OUT">Record a check-out instead</option>
          </select>
        </Field>
        <Field
          label="Corrected time"
          htmlFor={`${idPrefix}-time`}
          hint={action === "VOID" ? "Not needed when voiding." : "The verified time within the event school day."}
        >
          <Input
            id={`${idPrefix}-time`}
            type="datetime-local"
            value={capturedAt}
            onChange={(e) => setCapturedAt(e.target.value)}
            disabled={busy || action === "VOID"}
          />
        </Field>
        <Field label="Reason (required)" htmlFor={`${idPrefix}-reason`}>
          <select id={`${idPrefix}-reason`} className={selectCls} value={reason}
            onChange={(e) => setReason(e.target.value as typeof reason)} disabled={busy} required>
            <option value="MISSED_SCAN">Missed scan</option>
            <option value="WRONG_DIRECTION">Wrong direction</option>
            <option value="WRONG_HOLDER">Wrong person</option>
            <option value="DUPLICATE">Duplicate</option>
            <option value="VERIFIED_REGISTER">Verified register</option>
          </select>
        </Field>
      </div>
      <FormStatus status={status} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
          {busy ? "Recording…" : "Record correction"}
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        The original event is never deleted — a correction is added to the
        audit trail with your reason.
      </p>
    </form>
  );
}

/** Pager for offset-based bounded lists. */
export function Pager({
  offset,
  pageSize,
  shown,
  hasMore,
  onPage,
  disabled,
}: {
  offset: number;
  pageSize: number;
  shown: number;
  hasMore?: boolean;
  onPage: (nextOffset: number) => void;
  disabled?: boolean;
}) {
  const page = Math.floor(offset / pageSize) + 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-muted-foreground" aria-live="polite">
        Page {page} · {shown} shown{hasMore ? " · more available" : ""}
      </p>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || offset === 0}
          onClick={() => onPage(Math.max(0, offset - pageSize))}
        >
          Previous
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || !hasMore}
          onClick={() => onPage(offset + pageSize)}
        >
          Next
        </Button>
      </div>
    </div>
  );
}



/* ------------------------------------------------------------------ */
/* Operator / staff picker (contract 1.2 GET /read/operators)          */
/* ------------------------------------------------------------------ */

/**
 * Searchable staff picker backed by GET /read/operators (owner/admin
 * only, up to 50 active staff per page). Debounced search; picking a
 * result sets the id and shows the display name. A 403 (presence.read
 * without owner/admin) degrades to a read-only view of the current
 * selection with an explanation — the page around it keeps working.
 */
export function OperatorPicker({
  id,
  label,
  hint,
  value,
  valueLabel,
  onChange,
  allowClear = false,
  clearLabel = "Clear selection",
  disabled = false,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  value: string;
  valueLabel?: string;
  onChange: (id: string, displayName: string) => void;
  allowClear?: boolean;
  clearLabel?: string;
  disabled?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [nonce, setNonce] = useState(0);
  const [results, setResults] = useState<PresenceOperatorDto[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listOperators(debounced, 0)
      .then((page) => {
        if (cancelled) return;
        setResults(page.data);
        setHasMore(page.hasMore);
        setForbidden(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 403) {
          setForbidden(true);
          setResults([]);
          setHasMore(false);
        } else {
          setError(err);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debounced, nonce]);

  const resolvedLabel =
    valueLabel ||
    results.find((operator) => operator.id === value)?.displayName ||
    "";

  if (forbidden) {
    return (
      <Field label={label} hint={hint}>
        <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-stone-50 px-3.5 py-3 dark:bg-stone-900/40">
          <p className="text-sm">
            {value ? (
              <>
                Current selection:{" "}
                {resolvedLabel ? (
                  <strong className="font-medium">{resolvedLabel}</strong>
                ) : (
                  <code title={value} className="font-mono text-xs">
                    {shortHolderId(value)}
                  </code>
                )}
              </>
            ) : (
              "No one selected."
            )}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Searching staff here needs owner or admin access, so this
            selection is read-only for you. Ask an owner or admin to change
            it.
          </p>
          {allowClear && value ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              disabled={disabled}
              onClick={() => onChange("", "")}
            >
              {clearLabel}
            </Button>
          ) : null}
        </div>
      </Field>
    );
  }

  return (
    <Field label={label} htmlFor={id} hint={hint}>
      <div className="flex min-w-0 flex-col gap-2">
        {value ? (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="success">Selected</Badge>
            <strong className="font-medium">
              {resolvedLabel || shortHolderId(value)}
            </strong>
            <code title={value} className="font-mono text-xs text-muted-foreground">
              {shortHolderId(value)}
            </code>
            {allowClear ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => onChange("", "")}
              >
                {clearLabel}
              </Button>
            ) : null}
          </p>
        ) : null}
        <span className="relative block min-w-0">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            id={id}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search staff by name…"
            className="pl-9"
            autoComplete="off"
            disabled={disabled}
          />
        </span>
        {loading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Searching staff…
          </p>
        ) : error ? (
          <p className="flex flex-wrap items-center gap-2 text-xs text-rose-700 dark:text-rose-400" role="alert">
            {errMsg(error)}
            <Button type="button" size="sm" variant="outline" onClick={() => setNonce((n) => n + 1)}>
              Retry search
            </Button>
          </p>
        ) : results.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No active staff match “{debounced}”. Check the spelling, or clear the search.
          </p>
        ) : (
          <>
            <ul
              className="flex max-h-56 min-w-0 flex-col gap-1 overflow-y-auto rounded-xl border border-border/70 p-1.5"
              aria-label="Staff search results"
            >
              {results.map((operator) => {
                const selected = operator.id === value;
                return (
                  <li key={operator.id}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-pressed={selected}
                      aria-label={`Select ${operator.displayName}`}
                      onClick={() => onChange(operator.id, operator.displayName)}
                      className={`flex min-h-10 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${
                        selected
                          ? "bg-emerald-50 font-medium dark:bg-emerald-950/40"
                          : "hover:bg-stone-50 dark:hover:bg-stone-900/40"
                      }`}
                    >
                      <span className="truncate">{operator.displayName}</span>
                      {selected ? <Badge variant="success">Selected</Badge> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
            {hasMore ? (
              <p className="text-xs text-muted-foreground">
                More staff match than are shown — keep typing to narrow the list.
              </p>
            ) : null}
          </>
        )}
      </div>
    </Field>
  );
}

/* ------------------------------------------------------------------ */
/* Holder workspace (Students / Staff)                                 */
/* ------------------------------------------------------------------ */

const HOLDER_PAGE = 50;

/**
 * One bounded day list for a holder kind, with a name/reference search
 * and a detail panel (that person's day + events) for the selection.
 * Search filters the loaded page by display name, class/role context or
 * holderId (contract 1.2 named read rows).
 */
export function HolderWorkspace({ kind }: { kind: "STUDENT" | "STAFF" }) {
  const [day, setDay] = useState(todayLagos());
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<NamedPresenceDay | null>(null);

  const list = useAsync(
    () => apiListDays({ day, kind, limit: HOLDER_PAGE, offset }),
    [day, kind, offset],
  );

  const visible = (list.data?.data ?? []).filter((row) =>
    matchesPersonSearch(row.person, row.holderId, search),
  );

  const detail = useAsync(
    async () => {
      if (!selected) return null;
      const [days, events] = await Promise.all([
        apiListDays({ day, kind, holderId: selected.holderId, limit: 7, offset: 0 }),
        apiListEvents({ day, kind, holderId: selected.holderId, limit: 50, offset: 0 }),
      ]);
      return { days: days.data, events: events.data, eventsHasMore: events.hasMore };
    },
    [selected?.holderId, day, kind],
  );

  const noun = kind === "STUDENT" ? "students" : "staff";

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <Panel
        title={kind === "STUDENT" ? "Student days" : "Staff days"}
        description="One row per person per school day, from gate scans, with names and class or role from the school record."
      >
        <div className="mb-4 grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-end">
          <Field label="School day" htmlFor={`holder-day-${kind}`}>
            <Input
              id={`holder-day-${kind}`}
              type="date"
              value={day}
              onChange={(e) => {
                setDay(e.target.value || todayLagos());
                setOffset(0);
                setSelected(null);
              }}
              className="sm:w-48"
            />
          </Field>
          <Field
            label="Search this page by name or reference"
            htmlFor={`holder-search-${kind}`}
            hint="Filters the loaded page only — it does not search the whole school."
          >
            <span className="relative block min-w-0">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden
              />
              <Input
                id={`holder-search-${kind}`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Name, class, role or reference…"
                className="pl-9"
                autoComplete="off"
              />
            </span>
          </Field>
        </div>

        {list.loading && !list.data ? (
          <LoadingState label={`Loading ${noun} for ${day}…`} />
        ) : list.error && !list.data ? (
          <ErrorState error={list.error} onRetry={list.reload} />
        ) : visible.length === 0 ? (
          <EmptyNote
            title={search ? "No match on this page" : `No ${noun} recorded for ${day}`}
            body={
              search
                ? "That name or reference does not appear in the loaded page. Clear the search, page forward, or check the date."
                : "No gate scans have produced a day record yet. If the school day has started, check that the policy is enabled and a station is scanning."
            }
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-3">
            <DayTable
              days={visible}
              onSelect={setSelected}
              selectedHolderId={selected?.holderId}
              caption={`${kind === "STUDENT" ? "Student" : "Staff"} attendance days for ${day}`}
            />
            <BoundedNote shown={visible.length} hasMore={list.data?.hasMore} noun={`${noun} days`} />
            <Pager
              offset={offset}
              pageSize={HOLDER_PAGE}
              shown={list.data?.data.length ?? 0}
              hasMore={list.data?.hasMore}
              onPage={setOffset}
              disabled={list.loading}
            />
          </div>
        )}
      </Panel>

      {selected ? (
        <Panel
          title={
            <span className="flex flex-wrap items-center gap-2">
              Person detail
              <PersonRef kind={selected.holderKind} holderId={selected.holderId} person={selected.person} />
            </span>
          }
          description={`Day record and gate events for ${day}.`}
          actions={
            <Button type="button" variant="outline" size="sm" onClick={() => setSelected(null)}>
              Close detail
            </Button>
          }
        >
          {detail.loading && !detail.data ? (
            <LoadingState label="Loading person detail…" />
          ) : detail.error && !detail.data ? (
            <ErrorState error={detail.error} onRetry={detail.reload} />
          ) : detail.data ? (
            <div className="flex min-w-0 flex-col gap-4">
              {detail.data.days.length > 0 ? (
                <DayTable days={detail.data.days} caption="Selected person day record" />
              ) : (
                <EmptyNote
                  title="No day record"
                  body="This person has events but no settled day record for the selected date yet."
                />
              )}
              <div className="min-w-0">
                <h3 className="mb-2 text-sm font-semibold">Gate events</h3>
                {detail.data.events.length === 0 ? (
                  <EmptyNote
                    title="No events"
                    body="No gate events were recorded for this person on the selected day."
                  />
                ) : (
                  <div className="flex min-w-0 flex-col gap-3">
                    <EventTable events={detail.data.events} caption="Selected person gate events" />
                    <BoundedNote
                      shown={detail.data.events.length}
                      hasMore={detail.data.eventsHasMore}
                      noun="events"
                    />
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </Panel>
      ) : null}
    </div>
  );
}
