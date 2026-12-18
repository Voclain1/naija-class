"use client";

import { useCallback, useEffect, useState } from "react";

import type {
  MyStaffAttendanceDto,
  StaffAttendanceCorrectableStatus,
  StaffAttendanceDayDto,
  StaffAttendanceRowDto,
  StaffAttendanceStatus,
} from "@school-kit/types";

import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api-client";
import {
  clockIn,
  clockOut,
  correctStaffAttendance,
  getMyStaffAttendance,
  getStaffAttendanceDay,
  updateStaffAttendanceSettings,
} from "@/lib/staff-attendance/staff-attendance-api";

// Staff attendance (2026-12-19): every staff member clocks in/out and
// sees their own last two weeks. The owner, admins, Principal, Head
// Teacher and deputies also see the whole school for a day; corrections
// are owner/admin/Principal/Head Teacher (deputies read only). This is
// staff attendance — the class registers under "Attendance" are students.

const STATUS_LABELS: Record<StaffAttendanceStatus, string> = {
  PRESENT: "Present",
  LATE: "Late",
  ABSENT: "Absent",
  EXCUSED: "Excused",
  NOT_CLOCKED_OUT: "Did not clock out",
  NOT_CLOCKED_IN_YET: "Not clocked in yet",
};

function timeLabel(value: string | null): string {
  if (!value) return "—";
  return new Date(value).toLocaleTimeString("en-NG", {
    timeZone: "Africa/Lagos",
    hour: "numeric",
    minute: "2-digit",
  });
}

function minuteLabel(minute: number): string {
  const hours = Math.floor(minute / 60);
  const minutes = minute % 60;
  const suffix = hours >= 12 ? "pm" : "am";
  const hour12 = hours % 12 === 0 ? 12 : hours % 12;
  return `${hour12}:${String(minutes).padStart(2, "0")} ${suffix}`;
}

function workedLabel(row: StaffAttendanceRowDto): string {
  if (row.minutesWorked === null) return "—";
  const hours = Math.floor(row.minutesWorked / 60);
  const minutes = row.minutesWorked % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function StatusBadge({ row }: { row: StaffAttendanceRowDto }) {
  const tone =
    row.status === "PRESENT"
      ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-900/40 dark:text-emerald-200"
      : row.status === "LATE" || row.status === "NOT_CLOCKED_OUT"
        ? "bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
        : row.status === "ABSENT"
          ? "bg-red-100 text-red-900 dark:bg-red-900/40 dark:text-red-200"
          : "bg-muted text-muted-foreground";
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>
      {STATUS_LABELS[row.status]}
      {row.status === "NOT_CLOCKED_OUT" && row.wasLate ? " · was late" : ""}
      {row.corrected ? " · corrected" : ""}
    </span>
  );
}

export function StaffAttendancePage() {
  const [mine, setMine] = useState<MyStaffAttendanceDto | null>(null);
  const [day, setDay] = useState<StaffAttendanceDayDto | null>(null);
  const [dayDate, setDayDate] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [startTime, setStartTime] = useState("");
  const [grace, setGrace] = useState("");

  const loadDay = useCallback(async (date?: string) => {
    try {
      const result = await getStaffAttendanceDay(date);
      setDay(result);
      setDayDate(result.date);
    } catch {
      // Teachers and other staff see only their own record — the
      // whole-school list simply is not shown.
      setDay(null);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const result = await getMyStaffAttendance();
      setMine(result);
      const start = result.settings.startMinute;
      setStartTime(
        `${String(Math.floor(start / 60)).padStart(2, "0")}:${String(start % 60).padStart(2, "0")}`,
      );
      setGrace(String(result.settings.lateGraceMinutes));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load staff attendance.");
    }
    await loadDay();
  }, [loadDay]);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const today = mine?.today;
  const canClockIn = today && !today.clockInAt;
  const canClockOut = today && today.clockInAt && !today.clockOutAt;

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="space-y-1">
        <h1 className="font-serif text-2xl font-semibold">Staff attendance</h1>
        <p className="text-sm text-muted-foreground">
          Clock in when you arrive and clock out when you leave.{" "}
          {mine
            ? `Staff are expected by ${minuteLabel(mine.settings.startMinute)}, with ${mine.settings.lateGraceMinutes} minutes' grace before it counts as late.`
            : ""}
        </p>
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
      {!mine || !today ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <>
          <section className="space-y-3 rounded-md border bg-card p-4">
            <h2 className="font-serif text-lg font-medium">Today — {today.name}</h2>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <StatusBadge row={today} />
              <span>In: {timeLabel(today.clockInAt)}</span>
              <span>Out: {timeLabel(today.clockOutAt)}</span>
              <span>Worked: {workedLabel(today)}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy || !canClockIn} onClick={() => void run(clockIn)}>
                Clock in
              </Button>
              <Button
                variant="outline"
                disabled={busy || !canClockOut}
                onClick={() => void run(clockOut)}
              >
                Clock out
              </Button>
            </div>
            {today.clockInAt && today.clockOutAt && (
              <p className="text-sm text-muted-foreground">
                You have clocked in and out today. If a time is wrong, ask the Principal,
                Head Teacher or an admin to correct it.
              </p>
            )}
          </section>

          <section className="space-y-2">
            <h2 className="font-serif text-lg font-medium">Your last two weeks</h2>
            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-left text-sm">
                <thead className="bg-muted/50">
                  <tr>
                    <th className="px-3 py-2 font-medium">Day</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">In</th>
                    <th className="px-3 py-2 font-medium">Out</th>
                    <th className="px-3 py-2 font-medium">Worked</th>
                  </tr>
                </thead>
                <tbody>
                  {mine.history.map((row) => (
                    <tr key={row.date} className="border-t">
                      <td className="px-3 py-2">{row.date}</td>
                      <td className="px-3 py-2">
                        <StatusBadge row={row} />
                      </td>
                      <td className="px-3 py-2">{timeLabel(row.clockInAt)}</td>
                      <td className="px-3 py-2">{timeLabel(row.clockOutAt)}</td>
                      <td className="px-3 py-2">{workedLabel(row)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {mine.settings.canEdit && (
            <section className="space-y-3 rounded-md border bg-card p-4">
              <h2 className="font-serif text-lg font-medium">Start time</h2>
              <p className="text-sm text-muted-foreground">
                Only the owner and admins can change this. It applies from the next
                clock-in; past days keep the start time they were judged by.
              </p>
              <div className="flex flex-wrap items-end gap-3 text-sm">
                <label className="space-y-1">
                  <span className="block">Expected by</span>
                  <input
                    type="time"
                    className="rounded-md border bg-background px-2 py-1"
                    value={startTime}
                    onChange={(e) => setStartTime(e.target.value)}
                  />
                </label>
                <label className="space-y-1">
                  <span className="block">Grace (minutes)</span>
                  <input
                    type="number"
                    min={0}
                    max={240}
                    className="w-24 rounded-md border bg-background px-2 py-1"
                    value={grace}
                    onChange={(e) => setGrace(e.target.value)}
                  />
                </label>
                <Button
                  size="sm"
                  disabled={busy || !startTime}
                  onClick={() =>
                    void run(async () => {
                      const [hours, minutes] = startTime.split(":").map(Number);
                      await updateStaffAttendanceSettings({
                        startMinute: (hours ?? 0) * 60 + (minutes ?? 0),
                        lateGraceMinutes: Number(grace) || 0,
                      });
                    })
                  }
                >
                  Save start time
                </Button>
              </div>
            </section>
          )}
        </>
      )}

      {day && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="font-serif text-lg font-medium">Whole school</h2>
              <p className="text-sm text-muted-foreground">
                {day.summary.PRESENT} present · {day.summary.LATE} late ·{" "}
                {day.summary.ABSENT} absent · {day.summary.EXCUSED} excused ·{" "}
                {day.summary.NOT_CLOCKED_OUT} did not clock out
                {day.isToday ? ` · ${day.summary.NOT_CLOCKED_IN_YET} not clocked in yet` : ""}
              </p>
            </div>
            <label className="space-y-1 text-sm">
              <span className="block">Day</span>
              <input
                type="date"
                className="rounded-md border bg-background px-2 py-1"
                value={dayDate}
                onChange={(e) => void loadDay(e.target.value)}
              />
            </label>
          </div>
          <div className="overflow-x-auto rounded-md border">
            <table className="w-full text-left text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="px-3 py-2 font-medium">Staff</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">In</th>
                  <th className="px-3 py-2 font-medium">Out</th>
                  <th className="px-3 py-2 font-medium">Worked</th>
                  {day.canManage && <th className="px-3 py-2 font-medium">Correct</th>}
                </tr>
              </thead>
              <tbody>
                {day.rows.map((row) => (
                  <tr key={row.userId} className="border-t">
                    <td className="px-3 py-2">
                      {row.name}
                      {row.note ? (
                        <span className="block text-xs text-muted-foreground">{row.note}</span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <StatusBadge row={row} />
                    </td>
                    <td className="px-3 py-2">{timeLabel(row.clockInAt)}</td>
                    <td className="px-3 py-2">{timeLabel(row.clockOutAt)}</td>
                    <td className="px-3 py-2">{workedLabel(row)}</td>
                    {day.canManage && (
                      <td className="px-3 py-2">
                        <select
                          aria-label={`Correct ${row.name}`}
                          className="rounded-md border bg-background px-2 py-1"
                          value=""
                          disabled={busy}
                          onChange={(e) => {
                            const status = e.target.value as StaffAttendanceCorrectableStatus;
                            if (!status) return;
                            void run(() =>
                              correctStaffAttendance(row.userId, day.date, { status }),
                            );
                          }}
                        >
                          <option value="">Mark as…</option>
                          <option value="PRESENT">Present</option>
                          <option value="LATE">Late</option>
                          <option value="ABSENT">Absent</option>
                          <option value="EXCUSED">Excused</option>
                        </select>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!day.canManage && (
            <p className="text-sm text-muted-foreground">
              You can see the whole school. Corrections are made by the Principal, Head
              Teacher or an admin.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
