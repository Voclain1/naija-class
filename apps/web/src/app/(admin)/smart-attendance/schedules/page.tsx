"use client";

/**
 * Smart Attendance — staff shift schedules + calendar overrides.
 * A rule targets one staff member, one role, or everyone (both blank);
 * higher priority wins when rules overlap. Calendar overrides mark a
 * single date as school day / non-school day regardless of policy.
 */

import { useState, type FormEvent } from "react";
import { CalendarOff, Loader2, Plus } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  EmptyNote,
  ErrorState,
  Field,
  FormStatus,
  LoadingState,
  OperatorPicker,
  Panel,
  SmartAttendanceShell,
  Toggle,
  WEEKDAYS,
  WeekdayPicker,
  asArray,
  errMsg,
  hhmmToMinutes,
  minutesToHHMM,
  pick,
  useAsync,
  type FormStatusState,
} from "@/components/smart-attendance/workspace";
import {
  listSchedules,
  putCalendar,
  putSchedule,
} from "@/lib/smart-attendance/smart-attendance-api";
import { shortHolderId, todayLagos } from "@/lib/smart-attendance/logic";

interface ScheduleForm {
  id: string | null;
  staffId: string;
  staffLabel: string;
  roleId: string;
  priority: string;
  weekdays: number[];
  start: string;
  durationMinutes: string;
  earlyGraceMinutes: string;
  lateGraceMinutes: string;
  enabled: boolean;
}

const blankForm = (): ScheduleForm => ({
  id: null,
  staffId: "",
  staffLabel: "",
  roleId: "",
  priority: "0",
  weekdays: [1, 2, 3, 4, 5],
  start: "07:30",
  durationMinutes: "480",
  earlyGraceMinutes: "30",
  lateGraceMinutes: "10",
  enabled: true,
});

function weekdayNames(values: number[] | undefined): string {
  if (!values || values.length === 0) return "No days";
  return WEEKDAYS.filter((d) => values.includes(d.value))
    .map((d) => d.short)
    .join(" · ");
}

export default function SmartAttendanceSchedulesPage() {
  const schedules = useAsync(() => listSchedules(), []);
  const [form, setForm] = useState<ScheduleForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<FormStatusState>(null);

  const [calDate, setCalDate] = useState(todayLagos());
  const [calIsSchoolDay, setCalIsSchoolDay] = useState(false);
  const [calLabel, setCalLabel] = useState("");
  const [calBusy, setCalBusy] = useState(false);
  const [calStatus, setCalStatus] = useState<FormStatusState>(null);

  const rows = asArray(schedules.data);

  function edit(row: Record<string, unknown>) {
    setStatus(null);
    setForm({
      id: pick<string>(row, "id") ?? null,
      staffId: pick<string>(row, "staffId") ?? "",
      staffLabel: "",
      roleId: pick<string>(row, "roleId") ?? "",
      priority: String(pick<number>(row, "priority") ?? 0),
      weekdays: pick<number[]>(row, "weekdays", "schoolWeekdays") ?? [1, 2, 3, 4, 5],
      start: minutesToHHMM(pick<number>(row, "startMinute")) || "07:30",
      durationMinutes: String(pick<number>(row, "durationMinutes") ?? 480),
      earlyGraceMinutes: String(pick<number>(row, "departureGraceMinutes") ?? 0),
      lateGraceMinutes: String(pick<number>(row, "graceMinutes") ?? 0),
      enabled: pick<boolean>(row, "enabled") ?? true,
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form) return;
    const startMinutes = hhmmToMinutes(form.start);
    const priority = Number(form.priority);
    const durationMinutes = Number(form.durationMinutes);
    const earlyGraceMinutes = Number(form.earlyGraceMinutes);
    const lateGraceMinutes = Number(form.lateGraceMinutes);
    if (form.weekdays.length === 0) {
      setStatus({ kind: "error", text: "Pick at least one weekday for this shift." });
      return;
    }
    if (startMinutes === null) {
      setStatus({ kind: "error", text: "Shift start must be a valid time of day." });
      return;
    }
    if (
      ![priority, durationMinutes, earlyGraceMinutes, lateGraceMinutes].every(
        (n) => Number.isInteger(n) && n >= 0,
      ) ||
      durationMinutes === 0
    ) {
      setStatus({
        kind: "error",
        text: "Priority, duration and graces must be whole numbers; duration must be at least 1 minute.",
      });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await putSchedule({
        id: form.id || crypto.randomUUID(),
        staffId: form.staffId.trim() || null,
        roleId: form.roleId.trim() || null,
        priority,
        weekdays: form.weekdays,
        startMinute: startMinutes,
        durationMinutes,
        graceMinutes: lateGraceMinutes,
        departureGraceMinutes: earlyGraceMinutes,
        enabled: form.enabled,
      });
      setStatus({ kind: "ok", text: "Shift rule saved." });
      setForm(null);
      schedules.reload();
    } catch (err) {
      setStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  }

  async function submitCalendar(event: FormEvent) {
    event.preventDefault();
    if (!calDate) {
      setCalStatus({ kind: "error", text: "Pick the date to override." });
      return;
    }
    setCalBusy(true);
    setCalStatus(null);
    try {
      await putCalendar({
        day: calDate,
        working: calIsSchoolDay,
        reason: "SUPERVISOR_REGISTER",
      });
      setCalStatus({
        kind: "ok",
        text: `${calDate} is now marked as ${calIsSchoolDay ? "a school day" : "not a school day"}${calLabel.trim() ? ` (${calLabel.trim()})` : ""}.`,
      });
      setCalLabel("");
    } catch (err) {
      setCalStatus({ kind: "error", text: errMsg(err) });
    } finally {
      setCalBusy(false);
    }
  }

  return (
    <SmartAttendanceShell
      active="schedules"
      title="Schedules"
      subtitle="Staff shift rules that refine the school-wide arrival time, plus one-off calendar overrides for holidays and special days."
      actions={
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            setStatus(null);
            setForm(blankForm());
          }}
        >
          <Plus className="h-4 w-4" aria-hidden /> New shift rule
        </Button>
      }
    >
      {form ? (
        <Panel
          title={form.id ? "Edit shift rule" : "New shift rule"}
          description="Leave staff and role blank to apply to everyone. When rules overlap, the higher priority wins; a staff-specific rule should outrank a role rule."
        >
          <form onSubmit={submit} className="flex min-w-0 flex-col gap-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <OperatorPicker
                id="schedule-staff"
                label="Staff member (optional)"
                hint="One person, picked by name. Leave blank to apply by role or to everyone."
                value={form.staffId}
                valueLabel={form.staffLabel}
                disabled={busy}
                allowClear
                clearLabel="Clear staff member"
                onChange={(staffId, staffLabel) =>
                  setForm({ ...form, staffId, staffLabel })
                }
              />
              <Field label="Role ID (optional)" htmlFor="schedule-role" hint="Applies to everyone holding this role.">
                <Input
                  id="schedule-role"
                  value={form.roleId}
                  onChange={(e) => setForm({ ...form, roleId: e.target.value })}
                  className="font-mono"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </Field>
            </div>

            <WeekdayPicker
              value={form.weekdays}
              onChange={(weekdays) => setForm({ ...form, weekdays })}
              disabled={busy}
              legend="Shift days"
            />

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
              <Field label="Shift start" htmlFor="schedule-start">
                <Input
                  id="schedule-start"
                  type="time"
                  value={form.start}
                  onChange={(e) => setForm({ ...form, start: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Duration (minutes)" htmlFor="schedule-duration" hint="480 = 8 hours.">
                <Input
                  id="schedule-duration"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  value={form.durationMinutes}
                  onChange={(e) => setForm({ ...form, durationMinutes: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Early grace (min)" htmlFor="schedule-early" hint="How early a check-in still counts.">
                <Input
                  id="schedule-early"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={form.earlyGraceMinutes}
                  onChange={(e) => setForm({ ...form, earlyGraceMinutes: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Late grace (min)" htmlFor="schedule-late" hint="After start before lateness counts.">
                <Input
                  id="schedule-late"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={form.lateGraceMinutes}
                  onChange={(e) => setForm({ ...form, lateGraceMinutes: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
              <Field label="Priority" htmlFor="schedule-priority" hint="Higher wins on overlap.">
                <Input
                  id="schedule-priority"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={form.priority}
                  onChange={(e) => setForm({ ...form, priority: e.target.value })}
                  disabled={busy}
                  required
                />
              </Field>
            </div>

            <Toggle
              label="Rule enabled"
              description="Disabled rules are ignored when judging lateness, but stay here for later."
              checked={form.enabled}
              onChange={(enabled) => setForm({ ...form, enabled })}
              disabled={busy}
            />
            <FormStatus status={status} />
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                {busy ? "Saving…" : "Save shift rule"}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setForm(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Panel>
      ) : (
        <FormStatus status={status} />
      )}

      <Panel title="Shift rules" description="Schedules only bite when the schedules feature is on in Settings; otherwise the policy arrival time judges everyone.">
        {schedules.loading && !schedules.data ? (
          <LoadingState label="Loading shift rules…" />
        ) : schedules.error && !schedules.data ? (
          <ErrorState error={schedules.error} onRetry={schedules.reload} />
        ) : rows.length === 0 ? (
          <EmptyNote
            title="No shift rules"
            body="Everyone is judged against the policy staff arrival time. Add a rule for early-duty, night or part-time shifts."
            action={
              <Button type="button" size="sm" onClick={() => setForm(blankForm())}>
                <Plus className="h-4 w-4" aria-hidden /> New shift rule
              </Button>
            }
          />
        ) : (
          <ul className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {rows.map((row, index) => {
              const id = String(pick(row, "id") ?? index);
              const staffId = pick<string>(row, "staffId");
              const roleId = pick<string>(row, "roleId");
              const enabled = pick<boolean>(row, "enabled") ?? true;
              return (
                <li
                  key={id}
                  className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border/80 bg-stone-50 p-4 dark:bg-stone-900/40"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 font-semibold">
                      {staffId
                        ? <>Staff <code title={staffId} className="font-mono text-sm">{shortHolderId(staffId)}</code></>
                        : roleId
                          ? <>Role <code title={roleId} className="font-mono text-sm">{shortHolderId(roleId)}</code></>
                          : "All staff"}
                    </span>
                    <Badge variant={enabled ? "success" : "muted"}>{enabled ? "Enabled" : "Disabled"}</Badge>
                  </span>
                  <p className="text-sm tabular-nums">
                    {minutesToHHMM(pick<number>(row, "startMinute")) || "—"}
                    {" · "}
                    {pick<number>(row, "durationMinutes") ?? "—"} min
                    {" · priority "}
                    {pick<number>(row, "priority") ?? 0}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {weekdayNames(pick<number[]>(row, "weekdays", "schoolWeekdays"))}
                    {" · early grace "}
                    {pick<number>(row, "departureGraceMinutes") ?? 0}m
                    {" · late grace "}
                    {pick<number>(row, "graceMinutes") ?? 0}m
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-auto self-start"
                    onClick={() => edit(row)}
                    aria-label={`Edit shift rule ${id}`}
                  >
                    Edit
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <Panel
        title={
          <span className="flex items-center gap-2">
            <CalendarOff className="h-5 w-5 text-emerald-700 dark:text-emerald-400" aria-hidden />
            Calendar override
          </span>
        }
        description="Mark one date as a school day or not, whatever the weekly policy says — public holidays, Saturday make-up classes, closure days."
      >
        <form onSubmit={submitCalendar} className="flex min-w-0 flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Date" htmlFor="calendar-date">
              <Input
                id="calendar-date"
                type="date"
                value={calDate}
                onChange={(e) => setCalDate(e.target.value)}
                disabled={calBusy}
                required
              />
            </Field>
            <Field label="Label (optional)" htmlFor="calendar-label" hint="e.g. Eid holiday, Inter-house sports.">
              <Input
                id="calendar-label"
                value={calLabel}
                onChange={(e) => setCalLabel(e.target.value)}
                disabled={calBusy}
              />
            </Field>
          </div>
          <Toggle
            label="This date is a school day"
            description="Off marks a holiday or closure: scans that day do not create normal day records. On forces a school day, e.g. a Saturday make-up class."
            checked={calIsSchoolDay}
            onChange={setCalIsSchoolDay}
            disabled={calBusy}
          />
          <FormStatus status={calStatus} />
          <div>
            <Button type="submit" disabled={calBusy}>
              {calBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {calBusy ? "Saving…" : "Save override"}
            </Button>
          </div>
        </form>
      </Panel>
    </SmartAttendanceShell>
  );
}
