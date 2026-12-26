"use client";
import { useCallback, useEffect, useState } from "react";
import type { HrAttendanceExceptionDto, HrAwayTodayDto, HrCoverLessonDto, HrEmployeeDto, HrLeaveRequestDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { assignHrCover, decideHrLeave, listHrAttendanceExceptions, listHrAwayToday, listHrCoverLessons, listHrLeaveRequests } from "@/lib/hr-api";
import { MyLeave } from "./my-leave";

export function HrLeavePanel({ employees, canApprove }: { employees: HrEmployeeDto[]; canApprove: boolean }) {
  const [requests, setRequests] = useState<HrLeaveRequestDto[]>([]);
  const [away, setAway] = useState<HrAwayTodayDto[]>([]);
  const [exceptions, setExceptions] = useState<HrAttendanceExceptionDto[]>([]);
  const [lessons, setLessons] = useState<HrCoverLessonDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const today = new Date().toISOString().slice(0, 10);
  const [cover, setCover] = useState({ employeeId: "", date: today, coverEmployeeId: "" });
  const load = useCallback(async () => {
    if (!canApprove) return;
    try {
      const [r, a, x] = await Promise.all([listHrLeaveRequests(), listHrAwayToday(), listHrAttendanceExceptions()]);
      setRequests(r); setAway(a); setExceptions(x);
    } catch (e) { setError(e instanceof Error ? e.message : "Leave could not be loaded."); }
  }, [canApprove]);
  useEffect(() => { void load(); }, [load]);
  async function act(fn: () => Promise<string>) {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await fn()); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong."); }
    finally { setBusy(false); }
  }
  const inputCls = "min-h-11 rounded-md border px-3 py-2 text-base sm:text-sm";
  return (
    <div className="space-y-6">
      {error ? <InlineAlert tone="destructive" title="Leave">{error}</InlineAlert> : null}
      {notice ? <p role="status" className="text-sm text-emerald-700">{notice}</p> : null}
      {canApprove ? (<>
      <section aria-label="Away today" className="rounded-lg border p-4">
        <h2 className="font-semibold">Away today ({away.length})</h2>
        {away.length === 0 ? <p className="text-sm text-muted-foreground">Nobody is on approved leave today.</p>
          : away.map((a) => <p key={a.employeeId} className="text-sm">{a.employeeName} — {a.leaveTypeName}</p>)}
      </section>
      <section aria-label="Leave requests" className="space-y-2">
        <h2 className="font-semibold">Leave requests</h2>
        {requests.length === 0 ? <p className="text-sm text-muted-foreground">No leave requests yet.</p> : requests.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
            <span className="font-medium">{r.employeeName}</span>
            <span className="text-sm">{r.leaveTypeName} · {String(r.startDate).slice(0, 10)} to {String(r.endDate).slice(0, 10)} · {r.days} day(s){r.paid ? "" : " · unpaid"}</span>
            <Badge>{r.status}</Badge>
            {r.overlapCount > 0 ? <Badge variant="outline">{r.overlapCount} other(s) away then</Badge> : null}
            {r.reason ? <span className="w-full text-sm text-muted-foreground">{r.reason}</span> : null}
            {r.status === "PENDING" ? (<>
              <Button size="sm" className="min-h-11" disabled={busy} onClick={() => void act(async () => { await decideHrLeave(r.id, true); return `Approved leave for ${r.employeeName}.`; })}>Approve</Button>
              <Button size="sm" variant="outline" className="min-h-11" disabled={busy} onClick={() => void act(async () => { await decideHrLeave(r.id, false); return `Rejected leave for ${r.employeeName}.`; })}>Reject</Button>
            </>) : null}
          </div>
        ))}
      </section>
      <section aria-label="Cover assignment" className="rounded-lg border p-4">
        <h2 className="mb-3 font-semibold">Lesson cover</h2>
        <div className="flex flex-wrap gap-2">
          <select aria-label="Absent teacher" className={inputCls} value={cover.employeeId} onChange={(e) => setCover({ ...cover, employeeId: e.target.value })}>
            <option value="">Absent teacher</option>{employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}</select>
          <input aria-label="Cover date" type="date" className={inputCls} value={cover.date} onChange={(e) => setCover({ ...cover, date: e.target.value })} />
          <Button className="min-h-11" disabled={busy || !cover.employeeId} onClick={() => void act(async () => { setLessons(await listHrCoverLessons(cover.employeeId, cover.date)); return "Lessons loaded."; })}>Show lessons</Button>
          <select aria-label="Cover teacher" className={inputCls} value={cover.coverEmployeeId} onChange={(e) => setCover({ ...cover, coverEmployeeId: e.target.value })}>
            <option value="">Cover teacher</option>{employees.filter((e) => e.id !== cover.employeeId).map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}</select>
        </div>
        <div className="mt-3 space-y-2">
          {lessons.map((l) => (
            <div key={l.entryId} className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
              <span>{l.slotLabel} · {l.classArmName} · {l.subjectName}</span>
              {l.coverEmployeeName ? <Badge>Cover: {l.coverEmployeeName}</Badge> : <Badge variant="outline">No cover yet</Badge>}
              <Button size="sm" className="min-h-11" disabled={busy || !cover.coverEmployeeId}
                onClick={() => void act(async () => { await assignHrCover({ date: cover.date, timetableEntryId: l.entryId, absentEmployeeId: cover.employeeId, coverEmployeeId: cover.coverEmployeeId }); setLessons(await listHrCoverLessons(cover.employeeId, cover.date)); return "Cover assigned."; })}>
                Assign cover</Button>
            </div>
          ))}
        </div>
      </section>
      <section aria-label="Attendance exceptions" className="rounded-lg border p-4">
        <h2 className="font-semibold">Attendance exceptions today</h2>
        {exceptions.length === 0 ? <p className="text-sm text-muted-foreground">No exceptions recorded today.</p>
          : exceptions.map((x, i) => <p key={i} className="text-sm"><Badge variant="outline">{x.kind}</Badge> {x.employeeName} — {x.detail}</p>)}
      </section>
      </>) : null}
      <section aria-label="My leave"><h2 className="mb-3 font-semibold">My leave</h2><MyLeave /></section>
    </div>
  );
}
