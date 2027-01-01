"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { HrDepartmentDto, HrEmployeeDto, HrEntitlementDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { EmployeeSlideover, hrStatusLabel } from "@/components/hr/employee-slideover";
import { HrLeavePanel } from "@/components/hr/leave-panel";
import { HrPayrollPanel } from "@/components/hr/payroll-panel";
import { useSlideoverParam } from "@/components/shared/detail-slideover";
import { useAuth } from "@/lib/auth/use-auth";
import {
  createHrDepartment,
  createHrEmployee,
  getHrEntitlement,
  importHrEmployees,
  listHrDepartments,
  listHrEmployees,
} from "@/lib/hr-api";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

function parseCsv(text: string) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = (lines[0] ?? "").split(",").map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const cells = line.split(",").map((c) => c.trim());
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { if (cells[i]) row[h] = cells[i]; });
    return {
      firstName: row.firstName ?? "",
      lastName: row.lastName ?? "",
      jobTitle: row.jobTitle ?? "",
      startDate: row.startDate ?? "",
      ...(row.email ? { email: row.email } : {}),
      ...(row.phone ? { phone: row.phone } : {}),
      ...(row.employeeNumber ? { employeeNumber: row.employeeNumber } : {}),
      ...(row.departmentName ? { departmentName: row.departmentName } : {}),
      ...(row.employmentType ? { employmentType: row.employmentType as never } : {}),
      ...(row.status ? { status: row.status as never } : {}),
    };
  });
}

function HrPageInner() {
  const { permissions, user } = useAuth();
  // ?employee=<id> deep link. Opening pushes so Back closes the panel;
  // Prev/Next replace so one Back still closes.
  const slideover = useSlideoverParam("employee");
  const selectedId = slideover.selectedId;
  const canManage = permissions.includes("hr.manage") || permissions.includes("*");
  const [entitlement, setEntitlement] = useState<HrEntitlementDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [departments, setDepartments] = useState<HrDepartmentDto[]>([]);
  const [employees, setEmployees] = useState<HrEmployeeDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [deptName, setDeptName] = useState("");
  const [csv, setCsv] = useState("");
  const [form, setForm] = useState({ firstName: "", lastName: "", jobTitle: "", email: "", startDate: "", departmentId: "", status: "PROBATION" });

  const load = useCallback(async () => {
    try {
      const ent = await getHrEntitlement();
      setEntitlement(ent);
      setLoadError(null);
      if (!ent.entitled) return;
      const [depts, emps] = await Promise.all([listHrDepartments(), listHrEmployees()]);
      setDepartments(depts);
      setEmployees(emps);
    } catch (e) {
      // A failed entitlement/list load must not strand the page on
      // "Loading HR..." forever (entitlement stays null): surface it with
      // a retry below. Action failures still go through `error`.
      setLoadError(errorMessage(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => employees.filter((e) =>
    (!statusFilter || e.status === statusFilter) &&
    (!search || `${e.fullName} ${e.jobTitle} ${e.email ?? ""} ${e.departmentName ?? ""}`.toLowerCase().includes(search.toLowerCase()))
  ), [employees, search, statusFilter]);
  const selectedIndex = visible.findIndex((e) => e.id === selectedId);
  const openEmployee = (id: string) => slideover.open(id);
  const step = (delta: number) => {
    const next = visible[selectedIndex + delta];
    if (next) slideover.step(next.id);
  };

  async function run(action: () => Promise<string>) {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await action()); await load(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  }

  if (!entitlement) {
    if (loadError) {
      return (
        <div className="space-y-4 p-6">
          <h1 className="text-2xl font-semibold">HR</h1>
          <InlineAlert tone="destructive" title="HR could not be loaded">
            {loadError} You may not have access to HR, or the connection dropped.
          </InlineAlert>
          <Button size="sm" variant="outline" onClick={() => { setLoadError(null); void load(); }}>Try again</Button>
        </div>
      );
    }
    return <div className="p-6">Loading HR...</div>;
  }
  if (!entitlement.entitled) {
    return (
      <div className="space-y-4 p-6">
        <h1 className="text-2xl font-semibold">HR</h1>
        <InlineAlert tone="warning" title="HR is not included in your current plan">
          HR core (employee profiles, departments, documents, onboarding, and probation) is available on paid plans. Pioneer schools can ask SchoolKit support to switch HR on for their school. Your school is on the {entitlement.plan} plan.
        </InlineAlert>
      </div>
    );
  }

  const probationCount = employees.filter((e) => e.status === "PROBATION" || e.status === "ONBOARDING").length;
  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold">HR</h1>
        <Badge variant="outline">{entitlement.source === "pioneer" ? "Pioneer" : entitlement.source === "manual" ? "Manual grant" : `${entitlement.plan} plan`}</Badge>
        <span className="text-sm text-muted-foreground">{employees.length} employees - {departments.length} departments - {probationCount} onboarding or on probation</span>
      </div>
      {error ? <InlineAlert tone="destructive" title="HR action failed">{error}</InlineAlert> : null}
      {loadError ? (
        <div className="space-y-2">
          <InlineAlert tone="destructive" title="HR could not be refreshed">{loadError}</InlineAlert>
          <Button size="sm" variant="outline" onClick={() => { setLoadError(null); void load(); }}>Try again</Button>
        </div>
      ) : null}
      {notice ? <p role="status" className="text-sm text-muted-foreground">{notice}</p> : null}

      <section aria-label="Departments" className="space-y-2">
        <h2 className="font-semibold">Departments</h2>
        <div className="flex flex-wrap gap-2">
          {departments.map((d) => <Badge key={d.id} variant="secondary">{d.name} ({d.employeeCount})</Badge>)}
          {departments.length === 0 ? <span className="text-sm text-muted-foreground">No departments yet.</span> : null}
        </div>
        {canManage ? (
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void run(async () => { await createHrDepartment({ name: deptName.trim() }); setDeptName(""); return "Department created."; }); }}>
            <input aria-label="New department name" required className="rounded-md border bg-background px-2 py-2 text-sm" value={deptName} onChange={(e) => setDeptName(e.target.value)} placeholder="New department" />
            <Button size="sm" type="submit" disabled={busy || !deptName.trim()}>Add department</Button>
          </form>
        ) : null}
      </section>

      {canManage ? (
        <section aria-label="Add employee" className="space-y-2">
          <h2 className="font-semibold">Add employee</h2>
          <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void run(async () => {
            const created = await createHrEmployee({ firstName: form.firstName.trim(), lastName: form.lastName.trim(), jobTitle: form.jobTitle.trim(), startDate: form.startDate, status: form.status as never, ...(form.email.trim() ? { email: form.email.trim() } : {}), ...(form.departmentId ? { departmentId: form.departmentId } : {}) });
            setForm({ firstName: "", lastName: "", jobTitle: "", email: "", startDate: "", departmentId: "", status: "PROBATION" });
            openEmployee(created.id);
            return `Employee ${created.fullName} added with onboarding tasks and document checklist.`;
          }); }}>
            <input aria-label="First name" required className="rounded-md border bg-background px-2 py-2 text-sm" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} placeholder="First name" />
            <input aria-label="Last name" required className="rounded-md border bg-background px-2 py-2 text-sm" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} placeholder="Last name" />
            <input aria-label="Job title" required className="rounded-md border bg-background px-2 py-2 text-sm" value={form.jobTitle} onChange={(e) => setForm({ ...form, jobTitle: e.target.value })} placeholder="Job title" />
            <input aria-label="Employee email" type="email" className="rounded-md border bg-background px-2 py-2 text-sm" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="Email (optional)" />
            <input aria-label="Start date" type="date" required className="rounded-md border bg-background px-2 py-2 text-sm" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value })} />
            <select aria-label="Department" className="rounded-md border bg-background px-2 py-2 text-sm" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
              <option value="">No department</option>
              {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <select aria-label="Initial status" className="rounded-md border bg-background px-2 py-2 text-sm" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
              {["ONBOARDING", "PROBATION", "ACTIVE"].map((s) => <option key={s} value={s}>{hrStatusLabel(s)}</option>)}
            </select>
            <Button size="sm" type="submit" disabled={busy}>Add employee</Button>
          </form>
        </section>
      ) : null}

      {canManage ? (
        <section aria-label="Import employees" className="space-y-2">
          <h2 className="font-semibold">Import employees (CSV)</h2>
          <p className="text-sm text-muted-foreground">Paste CSV with headers firstName,lastName,jobTitle,startDate and optional email,phone,employeeNumber,departmentName,employmentType,status. Departments are created by name; duplicates are skipped.</p>
          <textarea aria-label="Employee CSV" className="w-full rounded-md border bg-background px-2 py-2 text-sm" rows={4} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"firstName,lastName,jobTitle,startDate,departmentName\nAdaeze,Okafor,Teacher,2027-01-05,Primary"} />
          <Button size="sm" disabled={busy || !csv.trim()} onClick={() => void run(async () => {
            const rows = parseCsv(csv);
            if (rows.length === 0) throw new Error("No CSV rows found. Include a header row and at least one employee.");
            const result = await importHrEmployees(rows as never);
            setCsv("");
            const errs = result.errors.map((x) => `row ${x.row}: ${x.message}`).join("; ");
            return `Import complete: ${result.created} created, ${result.skipped} skipped.${errs ? ` ${errs}` : ""}`;
          })}>Import employees</Button>
        </section>
      ) : null}

      <section aria-label="Employees" className="space-y-2">
        <h2 className="font-semibold">Employees</h2>
        <div className="flex flex-wrap gap-2">
          <input aria-label="Search employees" className="rounded-md border bg-background px-2 py-2 text-sm" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, title, department" />
          <select aria-label="Filter by status" className="rounded-md border bg-background px-2 py-2 text-sm" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">All statuses</option>
            {["ONBOARDING", "PROBATION", "ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"].map((s) => <option key={s} value={s}>{hrStatusLabel(s)}</option>)}
          </select>
        </div>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-sm">
            <thead><tr className="border-b text-left"><th className="p-2">Employee</th><th className="p-2">Department</th><th className="p-2">Status</th><th className="p-2">Start date</th><th className="p-2">Onboarding</th><th className="p-2">Documents</th><th className="p-2" /></tr></thead>
            <tbody>
              {visible.map((emp) => (
                <tr key={emp.id} className="cursor-pointer border-b hover:bg-muted/50" onClick={() => openEmployee(emp.id)}>
                  <td className="p-2"><span className="font-medium">{emp.fullName}</span><span className="block text-muted-foreground">{emp.jobTitle}</span></td>
                  <td className="p-2">{emp.departmentName ?? "-"}</td>
                  <td className="p-2"><Badge variant="outline">{hrStatusLabel(emp.status)}</Badge></td>
                  <td className="p-2">{String(emp.startDate).slice(0, 10)}</td>
                  <td className="p-2">{emp.onboardingDone}/{emp.onboardingTotal}</td>
                  <td className="p-2">{emp.documentsVerified}/{emp.documentsTotal} verified</td>
                  <td className="p-2"><Button size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); openEmployee(emp.id); }}>View</Button></td>
                </tr>
              ))}
              {visible.length === 0 ? <tr><td className="p-2 text-muted-foreground" colSpan={7}>No employees match.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>

      <HrLeavePanel employees={employees} canApprove={permissions.includes("hr.leave.approve") || permissions.includes("*")} />

      {/* Payroll (Phase 3) is money data: only people with payroll.read
          (owner via "*", admin, bursar) see the panel at all, including
          their own payslips inside it. Staff without payroll.read reach
          their payslips only once a self-service surface exists outside
          this hr.read-gated page. */}
      {permissions.includes("payroll.read") || permissions.includes("*") ? (
        <HrPayrollPanel employees={employees} permissions={permissions} currentUserId={user?.id ?? null} />
      ) : null}

      {selectedId ? (
        <EmployeeSlideover key={selectedId} employeeId={selectedId} departments={departments} canManage={canManage}
          onClose={slideover.close}
          onPrev={selectedIndex > 0 ? () => step(-1) : undefined}
          onNext={selectedIndex >= 0 && selectedIndex < visible.length - 1 ? () => step(1) : undefined}
          position={selectedIndex >= 0 ? `${selectedIndex + 1} of ${visible.length}` : null}
          onChanged={() => void load()} />
      ) : null}
    </div>
  );
}

export default function HrPage() {
  return <Suspense fallback={<div className="p-6">Loading HR...</div>}><HrPageInner /></Suspense>;
}
