"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { HrDepartmentDto, HrEmployeeDetailDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import {
  addHrDocument,
  addHrOnboardingTask,
  confirmHrProbation,
  deleteHrDocument,
  extendHrProbation,
  getHrEmployee,
  updateHrDocument,
  updateHrEmployee,
  updateHrOnboardingTask,
} from "@/lib/hr-api";

export function hrStatusLabel(status: string): string {
  return status.toLowerCase().replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

function dateLabel(value: string | Date | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString("en-NG", { dateStyle: "medium" });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

export function EmployeeSlideover({ employeeId, departments, canManage, onClose, onPrev, onNext, onChanged }: {
  employeeId: string;
  departments: HrDepartmentDto[];
  canManage: boolean;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onChanged: () => void | Promise<void>;
}) {
  const [employee, setEmployee] = useState<HrEmployeeDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [extendDate, setExtendDate] = useState("");
  const [docTitle, setDocTitle] = useState("");
  const [docType, setDocType] = useState("OTHER");
  const [taskTitle, setTaskTitle] = useState("");
  const closeRef = useRef<HTMLButtonElement>(null);
  // Stale-response guard: stepping Prev/Next changes employeeId while a
  // fetch is in flight. Only the latest request may write state, and the
  // previous employee is cleared on change so no action can ever target
  // them under the new selection. (The page also keys this component by
  // employeeId; this keeps the component safe on its own.)
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const detail = await getHrEmployee(employeeId);
      if (loadSeq.current !== seq || detail.id !== employeeId) return;
      setEmployee(detail);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setError(errorMessage(e));
    }
  }, [employeeId]);

  useEffect(() => {
    loadSeq.current += 1;
    setEmployee(null);
    setError(null);
    setNotice(null);
    setExtendDate("");
    setDocTitle("");
    setTaskTitle("");
    void load();
  }, [load]);
  useEffect(() => { closeRef.current?.focus(); }, [employeeId]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const inField = target && ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
      if (event.key === "Escape") onClose();
      if (!inField && event.key === "ArrowLeft" && onPrev) onPrev();
      if (!inField && event.key === "ArrowRight" && onNext) onNext();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrev, onNext]);

  async function act(fn: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNotice(success);
      await load();
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const current = employee && employee.id === employeeId ? employee : null;

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label="Employee detail">
      <button type="button" aria-label="Close employee detail" className="flex-1 bg-black/40" onClick={onClose} />
      <div className="flex w-full max-w-xl flex-col overflow-y-auto bg-background shadow-xl">
        <div className="sticky top-0 z-10 flex items-center gap-2 border-b bg-background p-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-semibold">{current?.fullName ?? "Employee"}</h2>
            <p className="truncate text-sm text-muted-foreground">
              {current ? `${current.jobTitle}${current.departmentName ? ` - ${current.departmentName}` : ""}` : "Loading"}
            </p>
          </div>
          {current ? <Badge variant="secondary">{hrStatusLabel(current.status)}</Badge> : null}
          <Button size="sm" variant="outline" onClick={onPrev} disabled={!onPrev} aria-label="Previous employee">Prev</Button>
          <Button size="sm" variant="outline" onClick={onNext} disabled={!onNext} aria-label="Next employee">Next</Button>
          <Button ref={closeRef} size="sm" variant="outline" onClick={onClose}>Close</Button>
        </div>
        <div className="space-y-6 p-4">
          {error ? <InlineAlert tone="destructive">{error}</InlineAlert> : null}
          {notice ? <p role="status" className="text-sm font-medium text-emerald-700">{notice}</p> : null}
          {!current ? <p className="text-sm text-muted-foreground">Loading employee</p> : (
            <>
              <section aria-label="Employee profile" className="space-y-2">
                <h3 className="font-semibold">Profile</h3>
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <div><dt className="text-muted-foreground">Employee number</dt><dd>{current.employeeNumber ?? "-"}</dd></div>
                  <div><dt className="text-muted-foreground">Employment type</dt><dd>{hrStatusLabel(current.employmentType)}</dd></div>
                  <div><dt className="text-muted-foreground">Email</dt><dd>{current.email ?? "-"}</dd></div>
                  <div><dt className="text-muted-foreground">Phone</dt><dd>{current.phone ?? "-"}</dd></div>
                  <div><dt className="text-muted-foreground">Start date</dt><dd>{dateLabel(current.startDate)}</dd></div>
                  <div><dt className="text-muted-foreground">Probation ends</dt><dd>{dateLabel(current.probationEndDate)}</dd></div>
                  <div><dt className="text-muted-foreground">Emergency contact</dt><dd>{current.emergencyContactName ?? "-"}</dd></div>
                  <div><dt className="text-muted-foreground">Address</dt><dd>{current.address ?? "-"}</dd></div>
                </dl>
              </section>

              <section aria-label="Probation" className="space-y-2">
                <h3 className="font-semibold">Probation</h3>
                <p className="text-sm text-muted-foreground">
                  {current.probationConfirmedAt
                    ? `Confirmed ${dateLabel(current.probationConfirmedAt)}`
                    : `Probation ends ${dateLabel(current.probationEndDate)}`}
                </p>
                {canManage && !current.probationConfirmedAt && (current.status === "ONBOARDING" || current.status === "PROBATION") ? (
                  <div className="flex flex-wrap items-end gap-2">
                    <Button size="sm" disabled={busy} onClick={() => void act(() => confirmHrProbation(current.id), "Probation confirmed. Employee is now active.")}>Confirm probation</Button>
                    <label className="text-sm">Extend to
                      <input aria-label="Extend probation to" type="date" className="mt-1 block rounded-md border bg-background px-2 py-2" value={extendDate} onChange={(e) => setExtendDate(e.target.value)} />
                    </label>
                    <Button size="sm" variant="outline" disabled={busy || !extendDate} onClick={() => void act(() => extendHrProbation(current.id, extendDate), "Probation extended.")}>Extend probation</Button>
                  </div>
                ) : null}
                {canManage ? (
                  <div className="flex flex-wrap items-end gap-2 pt-1">
                    <label className="text-sm">Department
                      <select aria-label="Employee department" className="mt-1 block rounded-md border bg-background px-2 py-2" value={current.departmentId ?? ""} disabled={busy}
                        onChange={(e) => void act(() => updateHrEmployee(current.id, { departmentId: e.target.value || null }), "Department updated.")}>
                        <option value="">No department</option>
                        {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                      </select>
                    </label>
                    <label className="text-sm">Status
                      <select aria-label="Employee status" className="mt-1 block rounded-md border bg-background px-2 py-2" value={current.status} disabled={busy}
                        onChange={(e) => void act(() => updateHrEmployee(current.id, { status: e.target.value as never }), "Status updated.")}>
                        {["ONBOARDING", "PROBATION", "ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"].map((s) => <option key={s} value={s}>{hrStatusLabel(s)}</option>)}
                      </select>
                    </label>
                  </div>
                ) : null}
              </section>

              <section aria-label="Onboarding checklist" className="space-y-2">
                <h3 className="font-semibold">Onboarding ({current.onboardingDone}/{current.onboardingTotal})</h3>
                <ul className="space-y-2">
                  {current.onboardingTasks.map((task) => (
                    <li key={task.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
                      <span className="flex-1">{task.title}<span className="block text-muted-foreground">Due {dateLabel(task.dueDate)}</span></span>
                      <Badge variant="outline">{hrStatusLabel(task.status)}</Badge>
                      {canManage && task.status !== "DONE" ? (
                        <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => updateHrOnboardingTask(current.id, task.id, { status: "DONE" }), "Onboarding task completed.")}>Mark done</Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {canManage ? (
                  <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void act(async () => { await addHrOnboardingTask(current.id, { title: taskTitle.trim() }); setTaskTitle(""); }, "Onboarding task added."); }}>
                    <input aria-label="New onboarding task" required className="flex-1 rounded-md border bg-background px-2 py-2 text-sm" value={taskTitle} onChange={(e) => setTaskTitle(e.target.value)} placeholder="Add onboarding task" />
                    <Button size="sm" type="submit" disabled={busy || !taskTitle.trim()}>Add task</Button>
                  </form>
                ) : null}
              </section>

              <section aria-label="Employee documents" className="space-y-2">
                <h3 className="font-semibold">Documents ({current.documentsVerified}/{current.documentsTotal} verified)</h3>
                <ul className="space-y-2">
                  {current.documents.map((doc) => (
                    <li key={doc.id} className="flex items-center gap-2 rounded-md border p-2 text-sm">
                      <span className="flex-1">{doc.title}<span className="block text-muted-foreground">{hrStatusLabel(doc.type)}{doc.reference ? ` - ${doc.reference}` : ""}{doc.expiresAt ? ` - expires ${dateLabel(doc.expiresAt)}` : ""}</span></span>
                      <Badge variant="outline">{hrStatusLabel(doc.status)}</Badge>
                      {canManage ? (
                        <>
                          <select aria-label={`Document status for ${doc.title}`} className="rounded-md border bg-background px-1 py-1" value={doc.status} disabled={busy}
                            onChange={(e) => void act(() => updateHrDocument(current.id, doc.id, { status: e.target.value as never }), "Document updated.")}>
                            {["PENDING", "RECEIVED", "VERIFIED", "REJECTED", "EXPIRED"].map((s) => <option key={s} value={s}>{hrStatusLabel(s)}</option>)}
                          </select>
                          <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => deleteHrDocument(current.id, doc.id), "Document removed.")}>Remove</Button>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
                {canManage ? (
                  <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void act(async () => { await addHrDocument(current.id, { title: docTitle.trim(), type: docType as never }); setDocTitle(""); }, "Document added."); }}>
                    <input aria-label="New document title" required className="flex-1 rounded-md border bg-background px-2 py-2 text-sm" value={docTitle} onChange={(e) => setDocTitle(e.target.value)} placeholder="Add document" />
                    <select aria-label="New document type" className="rounded-md border bg-background px-2 py-2 text-sm" value={docType} onChange={(e) => setDocType(e.target.value)}>
                      {["CONTRACT", "ID", "CERTIFICATE", "TAX", "PENSION", "BANK", "OTHER"].map((s) => <option key={s} value={s}>{hrStatusLabel(s)}</option>)}
                    </select>
                    <Button size="sm" type="submit" disabled={busy || !docTitle.trim()}>Add document</Button>
                  </form>
                ) : null}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
