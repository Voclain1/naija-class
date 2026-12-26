"use client";
import { useCallback, useEffect, useState } from "react";
import type { HrMyLeaveDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { cancelMyHrLeave, getMyHrLeave, requestHrLeave } from "@/lib/hr-api";

export function MyLeave() {
  const [data, setData] = useState<HrMyLeaveDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ leaveTypeId: "", startDate: "", endDate: "", reason: "" });
  const load = useCallback(async () => {
    try { const d = await getMyHrLeave(); setData(d); setForm((f) => ({ ...f, leaveTypeId: f.leaveTypeId || d.types[0]?.id || "" })); }
    catch (e) { setError(e instanceof Error ? e.message : "Leave could not be loaded."); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function act(fn: () => Promise<string>) {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await fn()); await load(); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong."); }
    finally { setBusy(false); }
  }
  if (!data) return error ? <InlineAlert tone="destructive" title="My leave">{error}</InlineAlert> : <p>Loading my leave...</p>;
  const inputCls = "min-h-11 w-full rounded-md border px-3 py-2 text-base sm:text-sm";
  return (
    <div className="space-y-6">
      {error ? <InlineAlert tone="destructive" title="Leave">{error}</InlineAlert> : null}
      {notice ? <p role="status" className="text-sm text-emerald-700">{notice}</p> : null}
      <section aria-label="Leave balances" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {data.balances.map((b) => (
          <div key={b.leaveTypeId} className="rounded-lg border p-4">
            <p className="font-medium">{b.name}</p>
            <p className="text-2xl font-semibold">{b.remainingDays}<span className="text-sm font-normal"> days left</span></p>
            <p className="text-sm text-muted-foreground">{b.usedDays} used · {b.pendingDays} pending · {b.entitledDays} entitled{b.paid ? "" : " · unpaid"}</p>
          </div>
        ))}
      </section>
      <section aria-label="Request leave" className="rounded-lg border p-4">
        <h2 className="mb-3 font-semibold">Request leave</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="text-sm">Type<select aria-label="Leave type" className={inputCls} value={form.leaveTypeId} onChange={(e) => setForm({ ...form, leaveTypeId: e.target.value })}>
            {data.types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          <label className="text-sm">Reason<input aria-label="Reason" className={inputCls} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></label>
          <label className="text-sm">Start date<input aria-label="Start date" type="date" className={inputCls} value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} /></label>
          <label className="text-sm">End date<input aria-label="End date" type="date" className={inputCls} value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} /></label>
        </div>
        <Button className="mt-3 min-h-11" disabled={busy || !form.leaveTypeId || !form.startDate || !form.endDate}
          onClick={() => void act(async () => { await requestHrLeave({ leaveTypeId: form.leaveTypeId, startDate: form.startDate, endDate: form.endDate, reason: form.reason || undefined, idempotencyKey: `leave-${Date.now()}` }); return "Leave request sent for approval."; })}>
          Send request</Button>
      </section>
      <section aria-label="My requests" className="space-y-2">
        <h2 className="font-semibold">My requests</h2>
        {data.requests.length === 0 ? <p className="text-sm text-muted-foreground">No leave requests yet.</p> : data.requests.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
            <span className="font-medium">{r.leaveTypeName}</span>
            <span className="text-sm">{String(r.startDate).slice(0, 10)} to {String(r.endDate).slice(0, 10)} · {r.days} day(s)</span>
            <Badge>{r.status}</Badge>
            {r.decisionNote ? <span className="text-sm text-muted-foreground">{r.decisionNote}</span> : null}
            {r.status === "PENDING" ? <Button size="sm" variant="outline" className="min-h-11" disabled={busy}
              onClick={() => void act(async () => { await cancelMyHrLeave(r.id); return "Request cancelled."; })}>Cancel</Button> : null}
          </div>
        ))}
      </section>
    </div>
  );
}
