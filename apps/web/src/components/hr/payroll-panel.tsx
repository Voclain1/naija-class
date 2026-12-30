"use client";

// HR Phase 3 payroll panel. Plain language, mobile-safe: every control is at
// least 44px tall, tables scroll inside their own box so the page itself
// never overflows sideways. All money arrives as integer kobo and is only
// formatted to naira for display; typed naira is converted back to kobo
// with string arithmetic before it is sent. Nothing is computed here that
// the API did not return (the one exception is adding up the NHF and loan
// columns the API already sent per line, because the run total has no NHF
// or loan field — see the remittance box).
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import type {
  HrEmployeeDto,
  HrEmployeePayProfileDto,
  HrLoanDto,
  HrMyPayslipDto,
  HrPayrollConfigDto,
  HrPayrollExportDto,
  HrPayrollRunDto,
  HrPayrollRunLineDto,
  HrSalaryComponentCalc,
  HrSalaryComponentKind,
  HrSalaryStructureDto,
} from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { formatKobo } from "@/lib/finance/format";
import { koboToNairaInput, nairaInputToKobo } from "@/lib/finance/naira-input";
import {
  adjustHrPayrollLine,
  approveHrPayrollRun,
  createHrLoan,
  createHrPayrollRun,
  createHrSalaryStructure,
  exportHrPayrollBank,
  exportHrPayrollRemittance,
  getHrPayrollConfig,
  getHrPayrollRun,
  listHrLoans,
  listHrPayProfiles,
  listHrPayrollRuns,
  listHrSalaryStructures,
  listMyHrPayslips,
  markHrPayrollRunPaid,
  regenerateHrPayrollRun,
  rejectHrPayrollRun,
  submitHrPayrollRun,
  updateHrPayrollConfig,
  upsertHrPayProfile,
} from "@/lib/hr-api";

const inputCls = "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 py-2 text-base sm:text-sm";
const labelCls = "block text-sm font-medium";
const hintCls = "text-sm text-muted-foreground";
const sectionCls = "space-y-3 rounded-lg border p-4";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

// Like nairaInputToKobo, but zero is a real answer here (a basic salary of
// ₦0, a bonus cleared back to ₦0, no late deduction).
function nairaToKobo(input: string): number | null {
  const cleaned = input.replace(/[₦,\s]/g, "");
  if (cleaned === "" || cleaned === "0") return 0;
  return nairaInputToKobo(cleaned);
}

function bpsToPercent(bps: number): string {
  return String(bps / 100);
}
function percentToBps(input: string): number | null {
  const value = Number(input);
  if (!Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 100);
}

function periodLabel(period: string): string {
  const [year, month] = period.split("-").map(Number);
  if (!year || !month) return period;
  return new Date(year, month - 1, 1).toLocaleDateString("en-NG", { month: "long", year: "numeric" });
}
function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
function runStatusLabel(status: HrPayrollRunDto["status"]): string {
  switch (status) {
    case "DRAFT": return "Draft — not sent for approval";
    case "PENDING_APPROVAL": return "Waiting for approval";
    case "APPROVED": return "Approved — ready to pay";
    case "PAID": return "Paid";
  }
}
function downloadCsv(dto: HrPayrollExportDto, fallbackName: string) {
  const blob = new Blob([dto.csv], { type: dto.contentType || "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = dto.filename || fallbackName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

interface BandRow { upToNaira: string; ratePercent: string }
interface ComponentRow {
  name: string; kind: HrSalaryComponentKind; calc: HrSalaryComponentCalc;
  value: string; taxable: boolean; pensionable: boolean;
}

export function HrPayrollPanel({
  employees,
  permissions,
  currentUserId,
}: {
  employees: HrEmployeeDto[];
  permissions: string[];
  currentUserId: string | null;
}) {
  const canProcess = permissions.includes("payroll.process") || permissions.includes("*");
  const canTransfer = permissions.includes("payroll.transfer") || permissions.includes("*");

  const [config, setConfig] = useState<HrPayrollConfigDto | null>(null);
  const [structures, setStructures] = useState<HrSalaryStructureDto[]>([]);
  const [profiles, setProfiles] = useState<HrEmployeePayProfileDto[]>([]);
  const [loans, setLoans] = useState<HrLoanDto[]>([]);
  const [runs, setRuns] = useState<HrPayrollRunDto[]>([]);
  const [payslips, setPayslips] = useState<HrMyPayslipDto[]>([]);
  const [payslipError, setPayslipError] = useState<string | null>(null);
  const [selectedRun, setSelectedRun] = useState<HrPayrollRunDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [cfg, str, prof, ln, rn, slips] = await Promise.allSettled([
      getHrPayrollConfig(), listHrSalaryStructures(), listHrPayProfiles(),
      listHrLoans(), listHrPayrollRuns(), listMyHrPayslips(),
    ]);
    const failures: string[] = [];
    if (cfg.status === "fulfilled") setConfig(cfg.value); else failures.push(`settings: ${errorMessage(cfg.reason)}`);
    if (str.status === "fulfilled") setStructures(str.value); else failures.push(`salary structures: ${errorMessage(str.reason)}`);
    if (prof.status === "fulfilled") setProfiles(prof.value); else failures.push(`pay profiles: ${errorMessage(prof.reason)}`);
    if (ln.status === "fulfilled") setLoans(ln.value); else failures.push(`loans: ${errorMessage(ln.reason)}`);
    if (rn.status === "fulfilled") setRuns(rn.value); else failures.push(`payroll runs: ${errorMessage(rn.reason)}`);
    if (slips.status === "fulfilled") { setPayslips(slips.value); setPayslipError(null); }
    else setPayslipError(errorMessage(slips.reason));
    if (failures.length > 0) setError(`Some payroll information could not be loaded (${failures.join("; ")}).`);
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function act(key: string, fn: () => Promise<string>): Promise<boolean> {
    setBusy(key); setError(null); setNotice(null);
    try { setNotice(await fn()); return true; }
    catch (e) { setError(errorMessage(e)); return false; }
    finally { setBusy(null); }
  }

  // Run mutations are expected to return the whole run; if one ever returns
  // something without lines, re-fetch the run instead of trusting the shape.
  const applyRun = useCallback(async (run: HrPayrollRunDto) => {
    const full = Array.isArray(run.lines) ? run : await getHrPayrollRun(run.id);
    setSelectedRun(full);
    setRuns((prev) => {
      const rest = prev.filter((r) => r.id !== full.id);
      return [full, ...rest].sort((a, b) => b.period.localeCompare(a.period));
    });
    return full;
  }, []);

  // One row per employee, with their saved pay profile laid over it, so a
  // person with no profile yet can still be set up from this screen.
  const profileRows = useMemo(() => {
    const byEmployee = new Map(profiles.map((p) => [p.employeeId, p]));
    const rows: HrEmployeePayProfileDto[] = employees.map((emp) =>
      byEmployee.get(emp.id) ?? {
        employeeId: emp.id, employeeName: emp.fullName, departmentName: emp.departmentName,
        structureId: null, structureName: null, basicKobo: 0, bankName: null, bankCode: null,
        accountNumberMasked: null, accountName: null, taxIdMasked: null,
        pensionRsaMasked: null, pfaName: null, effectiveFrom: null,
      });
    for (const p of profiles) {
      if (!rows.some((r) => r.employeeId === p.employeeId)) rows.push(p);
    }
    return rows;
  }, [employees, profiles]);

  return (
    <div className="min-w-0 space-y-6">
      <div className="space-y-1">
        <h2 className="text-xl font-semibold">Payroll</h2>
        <p className={hintCls}>
          Set up pay once, then run each month: prepare a draft, check every person, send it for
          approval, then download the bank file and pay. Nothing is paid from inside SchoolKit —
          you pay from your bank as usual and mark the run paid here.
        </p>
        {!canProcess ? (
          <p className={hintCls}>You can view payroll, but only someone with payroll processing access can change it.</p>
        ) : null}
      </div>
      {error ? <InlineAlert tone="destructive" title="Payroll">{error}</InlineAlert> : null}
      {notice ? <p role="status" className="text-sm text-emerald-700">{notice}</p> : null}

      <ConfigSection config={config} canProcess={canProcess} busy={busy}
        onSave={(input) => act("config", async () => {
          setConfig(await updateHrPayrollConfig(input));
          return "Payroll settings saved. They apply to the next draft you prepare.";
        })} />

      <ProfilesSection rows={profileRows} structures={structures} canProcess={canProcess} busy={busy}
        onSave={(employeeId, input) => act(`profile-${employeeId}`, async () => {
          const saved = await upsertHrPayProfile(employeeId, input);
          setProfiles((prev) => [...prev.filter((p) => p.employeeId !== employeeId), saved]);
          return `Pay profile saved for ${saved.employeeName}.`;
        })} />

      <StructuresSection structures={structures} canProcess={canProcess} busy={busy}
        onCreate={(input) => act("structure", async () => {
          const created = await createHrSalaryStructure(input);
          setStructures((prev) => [...prev, created]);
          return `Salary structure “${created.name}” created. You can now put people on it below.`;
        })} />

      <LoansSection loans={loans} employees={employees} canProcess={canProcess} busy={busy}
        onCreate={(input) => act("loan", async () => {
          const created = await createHrLoan(input);
          setLoans((prev) => [created, ...prev]);
          return `Loan recorded for ${created.employeeName}. ${formatKobo(created.monthlyRepaymentKobo)} will come off their pay each month from ${periodLabel(created.startPeriod)}.`;
        })} />

      <RunsSection
        runs={runs} selectedRun={selectedRun} canProcess={canProcess} canTransfer={canTransfer}
        currentUserId={currentUserId} busy={busy}
        onSelect={(id) => act(`open-${id}`, async () => {
          setSelectedRun(await getHrPayrollRun(id));
          return "";
        })}
        onCreate={(input) => act("run-create", async () => {
          const created = await createHrPayrollRun(input);
          await applyRun(created);
          return `Draft payroll for ${periodLabel(created.period)} is ready below. Check each person before you send it for approval.`;
        })}
        onRunAction={(key, fn, done) => act(key, async () => {
          await applyRun(await fn());
          await load();
          return done;
        })}
        onExport={(key, fn, fallback, done) => act(key, async () => {
          downloadCsv(await fn(), fallback);
          return done;
        })}
      />

      <section aria-label="My payslips" className={sectionCls}>
        <h3 className="font-semibold">My payslips</h3>
        {payslipError ? (
          <p className={hintCls}>Your payslips could not be loaded ({payslipError}). If you have no employee record yet, ask the school office to add you.</p>
        ) : payslips.length === 0 ? (
          <p className={hintCls}>No payslips yet. When a payroll run that includes you is approved, your payslip will appear here.</p>
        ) : (
          <div className="space-y-2">
            {payslips.map((slip) => (
              <details key={slip.runId} className="rounded-md border">
                <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <span className="font-medium">{periodLabel(slip.period)}</span>
                  <Badge variant={slip.status === "PAID" ? "success" : "outline"}>{runStatusLabel(slip.status)}</Badge>
                  <span className="ml-auto font-semibold">Take-home {formatKobo(slip.netKobo)}</span>
                </summary>
                <div className="space-y-2 border-t px-3 py-3 text-sm">
                  <AmountList title="What you earned" basicKobo={slip.basicKobo} items={slip.earnings} totalLabel="Total pay before deductions" totalKobo={slip.grossKobo} />
                  <AmountList title="What was taken off" items={slip.deductions} totalLabel="Total deductions" totalKobo={slip.totalDeductionsKobo} />
                  <p className="flex justify-between border-t pt-2 font-semibold"><span>Take-home pay</span><span>{formatKobo(slip.netKobo)}</span></p>
                </div>
              </details>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function AmountList({ title, basicKobo, items, totalLabel, totalKobo }: {
  title: string; basicKobo?: number;
  items: { name: string; amountKobo: number }[];
  totalLabel: string; totalKobo: number;
}) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      {basicKobo !== undefined ? (
        <p className="flex justify-between gap-2"><span>Basic salary</span><span className="tabular-nums">{formatKobo(basicKobo)}</span></p>
      ) : null}
      {items.map((item, i) => (
        <p key={`${item.name}-${i}`} className="flex justify-between gap-2">
          <span className="min-w-0 break-words">{item.name}</span>
          <span className="tabular-nums">{formatKobo(item.amountKobo)}</span>
        </p>
      ))}
      {basicKobo === undefined && items.length === 0 ? <p className={hintCls}>Nothing.</p> : null}
      <p className="flex justify-between gap-2 font-medium"><span>{totalLabel}</span><span className="tabular-nums">{formatKobo(totalKobo)}</span></p>
    </div>
  );
}

function ConfigSection({ config, canProcess, busy, onSave }: {
  config: HrPayrollConfigDto | null; canProcess: boolean; busy: string | null;
  onSave: (input: Parameters<typeof updateHrPayrollConfig>[0]) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({
    payeEnabled: true, pensionEmployee: "", pensionEmployer: "", nhf: "",
    absenceDeductionEnabled: false, lateDeductionNaira: "", workingDays: "",
  });
  const [bands, setBands] = useState<BandRow[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  function startEditing() {
    if (!config) return;
    setForm({
      payeEnabled: config.payeEnabled,
      pensionEmployee: bpsToPercent(config.pensionEmployeeBps),
      pensionEmployer: bpsToPercent(config.pensionEmployerBps),
      nhf: bpsToPercent(config.nhfBps),
      absenceDeductionEnabled: config.absenceDeductionEnabled,
      lateDeductionNaira: koboToNairaInput(config.lateDeductionKoboPerDay),
      workingDays: String(config.workingDaysPerMonth),
    });
    setBands(config.payeBands.map((b) => ({
      upToNaira: b.upToAnnualKobo === null ? "" : koboToNairaInput(b.upToAnnualKobo),
      ratePercent: bpsToPercent(b.rateBps),
    })));
    setFormError(null);
    setEditing(true);
  }

  async function save() {
    const pensionEmployeeBps = percentToBps(form.pensionEmployee);
    const pensionEmployerBps = percentToBps(form.pensionEmployer);
    const nhfBps = percentToBps(form.nhf);
    const lateDeductionKoboPerDay = nairaToKobo(form.lateDeductionNaira);
    const workingDaysPerMonth = Number(form.workingDays);
    if (pensionEmployeeBps === null || pensionEmployerBps === null || nhfBps === null) {
      setFormError("Pension and NHF must be percentages between 0 and 100, for example 8 or 2.5.");
      return;
    }
    if (lateDeductionKoboPerDay === null) {
      setFormError("The late-coming deduction must be an amount in naira, for example 500. Use 0 for none.");
      return;
    }
    if (!Number.isInteger(workingDaysPerMonth) || workingDaysPerMonth < 1 || workingDaysPerMonth > 31) {
      setFormError("Working days in a month must be a whole number between 1 and 31.");
      return;
    }
    const payeBands: { upToAnnualKobo: number | null; rateBps: number }[] = [];
    for (const [i, band] of bands.entries()) {
      const rateBps = percentToBps(band.ratePercent);
      if (rateBps === null) { setFormError(`PAYE band ${i + 1}: the rate must be a percentage between 0 and 100.`); return; }
      if (band.upToNaira.trim() === "") {
        if (i !== bands.length - 1) { setFormError("Only the last PAYE band can be left open-ended (no upper limit)."); return; }
        payeBands.push({ upToAnnualKobo: null, rateBps });
      } else {
        const upToAnnualKobo = nairaInputToKobo(band.upToNaira);
        if (upToAnnualKobo === null) { setFormError(`PAYE band ${i + 1}: enter the yearly amount this band goes up to, in naira.`); return; }
        payeBands.push({ upToAnnualKobo, rateBps });
      }
    }
    if (payeBands.length === 0) { setFormError("Add at least one PAYE band, or turn PAYE off."); return; }
    setFormError(null);
    const ok = await onSave({
      payeEnabled: form.payeEnabled, payeBands, pensionEmployeeBps, pensionEmployerBps, nhfBps,
      absenceDeductionEnabled: form.absenceDeductionEnabled, lateDeductionKoboPerDay, workingDaysPerMonth,
    });
    if (ok) setEditing(false);
  }

  return (
    <section aria-label="Payroll settings" className={sectionCls}>
      <h3 className="font-semibold">Payroll settings</h3>
      {!config ? <p className={hintCls}>Settings could not be loaded.</p> : (<>
        <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-muted-foreground">PAYE (income tax)</dt>
            <dd>{config.payeEnabled
              ? config.payeBands.map((b) => `${bpsToPercent(b.rateBps)}%${b.upToAnnualKobo === null ? " above that" : ` up to ${formatKobo(b.upToAnnualKobo)} a year`}`).join(", ")
              : "Off — no tax is taken off"}</dd></div>
          <div><dt className="text-muted-foreground">Pension</dt>
            <dd>Staff {bpsToPercent(config.pensionEmployeeBps)}% · School {bpsToPercent(config.pensionEmployerBps)}%</dd></div>
          <div><dt className="text-muted-foreground">NHF (housing fund)</dt>
            <dd>{bpsToPercent(config.nhfBps)}% of basic salary</dd></div>
          <div><dt className="text-muted-foreground">Absence and late coming</dt>
            <dd>{config.absenceDeductionEnabled ? "Unpaid absence reduces pay" : "Absence does not reduce pay"}
              {config.lateDeductionKoboPerDay > 0 ? ` · ${formatKobo(config.lateDeductionKoboPerDay)} off per late day` : " · no late deduction"}</dd></div>
          <div><dt className="text-muted-foreground">Working days in a month</dt><dd>{config.workingDaysPerMonth}</dd></div>
        </dl>
        <InlineAlert tone="warning" title="Please confirm these figures">
          {config.defaultsNote} These rates are starting defaults to help you begin — they are not
          legal advice. Confirm them with your accountant or your state tax office before your
          first real payroll, and change them here if they tell you different figures.
        </InlineAlert>
        {canProcess && !editing ? (
          <div className="space-y-1">
            <Button variant="outline" className="min-h-11" onClick={startEditing}>Change settings</Button>
            <p className={hintCls}>Changing these settings is an owner or admin decision. If that is not you, please check with them first.</p>
          </div>
        ) : null}
        {canProcess && editing ? (
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            {formError ? <InlineAlert tone="destructive" title="Check the settings">{formError}</InlineAlert> : null}
            <label className="flex min-h-11 items-center gap-3 text-sm">
              <input type="checkbox" className="h-5 w-5 shrink-0" checked={form.payeEnabled}
                onChange={(e) => setForm({ ...form, payeEnabled: e.target.checked })} />
              Take PAYE (income tax) off pay
            </label>
            {form.payeEnabled ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">PAYE bands (yearly pay)</legend>
                <p className={hintCls}>Each band taxes the slice of yearly pay inside it at its rate. Leave the last band&apos;s limit empty — it covers everything above.</p>
                {bands.map((band, i) => (
                  <div key={i} className="flex flex-wrap items-end gap-2">
                    <label className="min-w-36 flex-1">
                      <span className={labelCls}>Up to (₦ a year){i === bands.length - 1 ? " — empty means no limit" : ""}</span>
                      <input inputMode="decimal" className={inputCls} value={band.upToNaira}
                        onChange={(e) => setBands(bands.map((b, j) => j === i ? { ...b, upToNaira: e.target.value } : b))} />
                    </label>
                    <label className="w-28">
                      <span className={labelCls}>Rate %</span>
                      <input inputMode="decimal" required className={inputCls} value={band.ratePercent}
                        onChange={(e) => setBands(bands.map((b, j) => j === i ? { ...b, ratePercent: e.target.value } : b))} />
                    </label>
                    <Button type="button" variant="outline" className="min-h-11" disabled={bands.length <= 1}
                      onClick={() => setBands(bands.filter((_, j) => j !== i))}>Remove</Button>
                  </div>
                ))}
                <Button type="button" variant="outline" className="min-h-11" disabled={bands.length >= 12}
                  onClick={() => setBands([...bands.slice(0, -1), { upToNaira: "", ratePercent: "" }, bands[bands.length - 1] ?? { upToNaira: "", ratePercent: "" }])}>
                  Add a band</Button>
              </fieldset>
            ) : null}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label><span className={labelCls}>Pension — staff share %</span>
                <input inputMode="decimal" required className={inputCls} value={form.pensionEmployee}
                  onChange={(e) => setForm({ ...form, pensionEmployee: e.target.value })} /></label>
              <label><span className={labelCls}>Pension — school share %</span>
                <input inputMode="decimal" required className={inputCls} value={form.pensionEmployer}
                  onChange={(e) => setForm({ ...form, pensionEmployer: e.target.value })} /></label>
              <label><span className={labelCls}>NHF % of basic</span>
                <input inputMode="decimal" required className={inputCls} value={form.nhf}
                  onChange={(e) => setForm({ ...form, nhf: e.target.value })} /></label>
            </div>
            <label className="flex min-h-11 items-center gap-3 text-sm">
              <input type="checkbox" className="h-5 w-5 shrink-0" checked={form.absenceDeductionEnabled}
                onChange={(e) => setForm({ ...form, absenceDeductionEnabled: e.target.checked })} />
              Reduce pay for unpaid leave and absence
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label><span className={labelCls}>Late-coming deduction (₦ per late day, 0 for none)</span>
                <input inputMode="decimal" required className={inputCls} value={form.lateDeductionNaira}
                  onChange={(e) => setForm({ ...form, lateDeductionNaira: e.target.value })} /></label>
              <label><span className={labelCls}>Working days in a month</span>
                <input inputMode="numeric" required className={inputCls} value={form.workingDays}
                  onChange={(e) => setForm({ ...form, workingDays: e.target.value })} /></label>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" className="min-h-11" disabled={busy === "config"}>
                {busy === "config" ? "Saving…" : "Save settings"}</Button>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setEditing(false)}>Cancel</Button>
            </div>
          </form>
        ) : null}
      </>)}
    </section>
  );
}

function componentSummary(c: HrSalaryStructureDto["components"][number]): string {
  const amount = c.calc === "FIXED_KOBO"
    ? formatKobo(c.amountKobo ?? 0)
    : `${bpsToPercent(c.rateBps ?? 0)}% of ${c.calc === "PERCENT_BASIC" ? "basic salary" : "total pay"}`;
  return `${c.name}: ${c.kind === "EARNING" ? "+" : "−"}${amount}`;
}

function StructuresSection({ structures, canProcess, busy, onCreate }: {
  structures: HrSalaryStructureDto[]; canProcess: boolean; busy: string | null;
  onCreate: (input: Parameters<typeof createHrSalaryStructure>[0]) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [rows, setRows] = useState<ComponentRow[]>([
    { name: "Transport allowance", kind: "EARNING", calc: "FIXED_KOBO", value: "", taxable: true, pensionable: false },
  ]);
  const [formError, setFormError] = useState<string | null>(null);

  async function save() {
    const components = [];
    for (const row of rows) {
      if (!row.name.trim()) { setFormError("Give every allowance or deduction a name, or remove the empty row."); return; }
      if (row.calc === "FIXED_KOBO") {
        const amountKobo = nairaToKobo(row.value);
        if (amountKobo === null) { setFormError(`“${row.name}”: enter the amount in naira.`); return; }
        components.push({ name: row.name.trim(), kind: row.kind, calc: row.calc, amountKobo, taxable: row.taxable, pensionable: row.pensionable });
      } else {
        const rateBps = percentToBps(row.value);
        if (rateBps === null) { setFormError(`“${row.name}”: enter a percentage between 0 and 100.`); return; }
        components.push({ name: row.name.trim(), kind: row.kind, calc: row.calc, rateBps, taxable: row.taxable, pensionable: row.pensionable });
      }
    }
    setFormError(null);
    const ok = await onCreate({ name: name.trim(), components });
    if (!ok) return;
    setName(""); setRows([{ name: "", kind: "EARNING", calc: "FIXED_KOBO", value: "", taxable: true, pensionable: false }]);
    setOpen(false);
  }

  return (
    <section aria-label="Salary structures" className={sectionCls}>
      <h3 className="font-semibold">Salary structures</h3>
      <p className={hintCls}>
        A structure is a ready-made set of allowances and deductions (for example “Teacher” with
        transport and housing allowances). Put people on a structure below and their pay is worked
        out from their basic salary plus the structure.
      </p>
      {structures.length === 0 ? <p className={hintCls}>No structures yet. People can still be paid basic salary only.</p> : (
        <ul className="space-y-2">
          {structures.map((s) => (
            <li key={s.id} className="rounded-md border p-3 text-sm">
              <span className="font-medium">{s.name}</span>
              {!s.isActive ? <Badge variant="muted" className="ml-2">Not in use</Badge> : null}
              <span className="block text-muted-foreground">
                {s.components.length === 0 ? "Basic salary only — no allowances or deductions."
                  : s.components.map(componentSummary).join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      )}
      {canProcess && !open ? (
        <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)}>Create a structure</Button>
      ) : null}
      {canProcess && open ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {formError ? <InlineAlert tone="destructive" title="Check the structure">{formError}</InlineAlert> : null}
          <label className="block max-w-md"><span className={labelCls}>Structure name</span>
            <input required minLength={2} className={inputCls} value={name} placeholder="e.g. Teacher"
              onChange={(e) => setName(e.target.value)} /></label>
          {rows.map((row, i) => (
            <div key={i} className="space-y-2 rounded-md border p-3">
              <div className="flex flex-wrap gap-2">
                <label className="min-w-40 flex-1"><span className={labelCls}>Name</span>
                  <input className={inputCls} value={row.name} placeholder="e.g. Housing allowance"
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, name: e.target.value } : r))} /></label>
                <label className="w-36"><span className={labelCls}>Adds or takes off?</span>
                  <select className={inputCls} value={row.kind}
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, kind: e.target.value as HrSalaryComponentKind } : r))}>
                    <option value="EARNING">Adds to pay</option>
                    <option value="DEDUCTION">Takes off pay</option>
                  </select></label>
                <label className="w-44"><span className={labelCls}>How is it worked out?</span>
                  <select className={inputCls} value={row.calc}
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, calc: e.target.value as HrSalaryComponentCalc } : r))}>
                    <option value="FIXED_KOBO">Fixed amount (₦)</option>
                    <option value="PERCENT_BASIC">% of basic salary</option>
                    <option value="PERCENT_GROSS">% of total pay</option>
                  </select></label>
                <label className="w-32"><span className={labelCls}>{row.calc === "FIXED_KOBO" ? "Amount (₦)" : "Percent %"}</span>
                  <input inputMode="decimal" className={inputCls} value={row.value}
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, value: e.target.value } : r))} /></label>
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" className="h-5 w-5" checked={row.taxable}
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, taxable: e.target.checked } : r))} />
                  Counts for tax (PAYE)</label>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" className="h-5 w-5" checked={row.pensionable}
                    onChange={(e) => setRows(rows.map((r, j) => j === i ? { ...r, pensionable: e.target.checked } : r))} />
                  Counts for pension</label>
                <Button type="button" variant="outline" className="min-h-11"
                  onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</Button>
              </div>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" className="min-h-11" disabled={rows.length >= 30}
              onClick={() => setRows([...rows, { name: "", kind: "EARNING", calc: "FIXED_KOBO", value: "", taxable: true, pensionable: false }])}>
              Add allowance or deduction</Button>
            <Button type="submit" className="min-h-11" disabled={busy === "structure" || name.trim().length < 2}>
              {busy === "structure" ? "Creating…" : "Create structure"}</Button>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function ProfilesSection({ rows, structures, canProcess, busy, onSave }: {
  rows: HrEmployeePayProfileDto[]; structures: HrSalaryStructureDto[];
  canProcess: boolean; busy: string | null;
  onSave: (employeeId: string, input: Parameters<typeof upsertHrPayProfile>[1]) => Promise<boolean>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({
    structureId: "", basicNaira: "", bankName: "", bankCode: "", accountNumber: "",
    accountName: "", taxId: "", pensionRsa: "", pfaName: "", effectiveFrom: "",
  });
  const [formError, setFormError] = useState<string | null>(null);
  const editing = rows.find((r) => r.employeeId === editingId) ?? null;

  function startEditing(row: HrEmployeePayProfileDto) {
    setForm({
      structureId: row.structureId ?? "", basicNaira: koboToNairaInput(row.basicKobo),
      bankName: row.bankName ?? "", bankCode: row.bankCode ?? "", accountNumber: "",
      accountName: row.accountName ?? "", taxId: "", pensionRsa: "",
      pfaName: row.pfaName ?? "", effectiveFrom: row.effectiveFrom ? String(row.effectiveFrom).slice(0, 10) : "",
    });
    setFormError(null);
    setEditingId(row.employeeId);
  }

  async function save() {
    if (!editing) return;
    const basicKobo = nairaToKobo(form.basicNaira);
    if (basicKobo === null) { setFormError("Enter the basic monthly salary in naira, for example 150000."); return; }
    if (form.accountNumber.trim() !== "" && !/^\d{10}$/.test(form.accountNumber.trim())) {
      setFormError("The bank account number must be exactly 10 digits."); return;
    }
    setFormError(null);
    const ok = await onSave(editing.employeeId, {
      structureId: form.structureId || null,
      basicKobo,
      ...(form.bankName.trim() ? { bankName: form.bankName.trim() } : {}),
      ...(form.bankCode.trim() ? { bankCode: form.bankCode.trim() } : {}),
      ...(form.accountNumber.trim() ? { accountNumber: form.accountNumber.trim() } : {}),
      ...(form.accountName.trim() ? { accountName: form.accountName.trim() } : {}),
      ...(form.taxId.trim() ? { taxId: form.taxId.trim() } : {}),
      ...(form.pensionRsa.trim() ? { pensionRsa: form.pensionRsa.trim() } : {}),
      ...(form.pfaName.trim() ? { pfaName: form.pfaName.trim() } : {}),
      ...(form.effectiveFrom ? { effectiveFrom: form.effectiveFrom } : {}),
    });
    if (ok) setEditingId(null);
  }

  return (
    <section aria-label="Pay profiles" className={sectionCls}>
      <h3 className="font-semibold">People&apos;s pay</h3>
      <p className={hintCls}>
        Each person&apos;s basic salary, bank name, account number and name on the account. Account numbers, tax IDs and
        pension numbers are shown partly hidden — only the last few digits.
      </p>
      {rows.length === 0 ? <p className={hintCls}>No employees yet. Add employees above first, then set up their pay here.</p> : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[640px] text-sm">
            <thead><tr className="border-b text-left">
              <th className="p-2">Person</th><th className="p-2">Basic salary</th>
              <th className="p-2">Structure</th><th className="p-2">Bank account</th>
              <th className="p-2">Tax / pension</th><th className="p-2" />
            </tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.employeeId} className="border-b align-top">
                  <td className="p-2"><span className="font-medium">{row.employeeName}</span>
                    {row.departmentName ? <span className="block text-muted-foreground">{row.departmentName}</span> : null}</td>
                  <td className="p-2 tabular-nums">{row.basicKobo > 0 ? formatKobo(row.basicKobo) : <Badge variant="warning">Not set</Badge>}</td>
                  <td className="p-2">{row.structureName ?? "Basic only"}</td>
                  <td className="p-2">{row.accountNumberMasked
                    ? <>{row.bankName ?? "Bank not named"}<span className="block text-muted-foreground">{row.accountNumberMasked}{row.accountName ? ` · ${row.accountName}` : ""}</span></>
                    : <Badge variant="warning">No account</Badge>}</td>
                  <td className="p-2 text-muted-foreground">
                    {row.taxIdMasked ? <span className="block">Tax {row.taxIdMasked}</span> : null}
                    {row.pensionRsaMasked ? <span className="block">RSA {row.pensionRsaMasked}{row.pfaName ? ` · ${row.pfaName}` : ""}</span> : null}
                    {!row.taxIdMasked && !row.pensionRsaMasked ? "—" : null}
                  </td>
                  <td className="p-2">
                    {canProcess ? (
                      <Button size="sm" variant="outline" className="min-h-11" onClick={() => startEditing(row)}>
                        {row.basicKobo > 0 ? "Edit pay" : "Set up pay"}</Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {canProcess && editing ? (
        <form className="space-y-3 rounded-md border p-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <h4 className="font-medium">Pay for {editing.employeeName}</h4>
          {formError ? <InlineAlert tone="destructive" title="Check the details">{formError}</InlineAlert> : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label><span className={labelCls}>Basic monthly salary (₦)</span>
              <input inputMode="decimal" required className={inputCls} value={form.basicNaira}
                onChange={(e) => setForm({ ...form, basicNaira: e.target.value })} /></label>
            <label><span className={labelCls}>Salary structure</span>
              <select className={inputCls} value={form.structureId}
                onChange={(e) => setForm({ ...form, structureId: e.target.value })}>
                <option value="">Basic salary only</option>
                {structures.filter((s) => s.isActive).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select></label>
            <label><span className={labelCls}>Bank name</span>
              <input className={inputCls} value={form.bankName} placeholder="e.g. GTBank"
                onChange={(e) => setForm({ ...form, bankName: e.target.value })} /></label>
            <label><span className={labelCls}>Bank code (for bank files, if you know it)</span>
              <input className={inputCls} value={form.bankCode}
                onChange={(e) => setForm({ ...form, bankCode: e.target.value })} /></label>
            <label><span className={labelCls}>Account number (10 digits)</span>
              <input inputMode="numeric" autoComplete="off" className={inputCls} value={form.accountNumber}
                placeholder={editing.accountNumberMasked ? `Saved: ${editing.accountNumberMasked} — leave empty to keep it` : "0123456789"}
                onChange={(e) => setForm({ ...form, accountNumber: e.target.value })} /></label>
            <label><span className={labelCls}>Name on the account</span>
              <input className={inputCls} value={form.accountName}
                onChange={(e) => setForm({ ...form, accountName: e.target.value })} /></label>
            <label><span className={labelCls}>Tax ID (optional)</span>
              <input autoComplete="off" className={inputCls} value={form.taxId}
                placeholder={editing.taxIdMasked ? `Saved: ${editing.taxIdMasked} — leave empty to keep it` : ""}
                onChange={(e) => setForm({ ...form, taxId: e.target.value })} /></label>
            <label><span className={labelCls}>Pension RSA number (optional)</span>
              <input autoComplete="off" className={inputCls} value={form.pensionRsa}
                placeholder={editing.pensionRsaMasked ? `Saved: ${editing.pensionRsaMasked} — leave empty to keep it` : ""}
                onChange={(e) => setForm({ ...form, pensionRsa: e.target.value })} /></label>
            <label><span className={labelCls}>Pension company (PFA, optional)</span>
              <input className={inputCls} value={form.pfaName}
                onChange={(e) => setForm({ ...form, pfaName: e.target.value })} /></label>
            <label><span className={labelCls}>This pay starts from (optional)</span>
              <input type="date" className={inputCls} value={form.effectiveFrom}
                onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} /></label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="min-h-11" disabled={busy === `profile-${editing.employeeId}`}>
              {busy === `profile-${editing.employeeId}` ? "Saving…" : "Save pay profile"}</Button>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setEditingId(null)}>Cancel</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function LoansSection({ loans, employees, canProcess, busy, onCreate }: {
  loans: HrLoanDto[]; employees: HrEmployeeDto[]; canProcess: boolean; busy: string | null;
  onCreate: (input: Parameters<typeof createHrLoan>[0]) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ employeeId: "", principalNaira: "", monthlyNaira: "", startPeriod: currentPeriod(), note: "" });
  const [formError, setFormError] = useState<string | null>(null);

  async function save() {
    const principalKobo = nairaInputToKobo(form.principalNaira);
    const monthlyRepaymentKobo = nairaInputToKobo(form.monthlyNaira);
    if (!form.employeeId) { setFormError("Choose who took the loan."); return; }
    if (principalKobo === null) { setFormError("Enter how much was borrowed, in naira."); return; }
    if (monthlyRepaymentKobo === null) { setFormError("Enter how much comes off their pay each month, in naira."); return; }
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(form.startPeriod)) { setFormError("Choose the month repayments start."); return; }
    setFormError(null);
    const ok = await onCreate({
      employeeId: form.employeeId, principalKobo, monthlyRepaymentKobo,
      startPeriod: form.startPeriod, ...(form.note.trim() ? { note: form.note.trim() } : {}),
    });
    if (!ok) return;
    setForm({ employeeId: "", principalNaira: "", monthlyNaira: "", startPeriod: currentPeriod(), note: "" });
    setOpen(false);
  }

  return (
    <section aria-label="Staff loans" className={sectionCls}>
      <h3 className="font-semibold">Staff loans and advances</h3>
      <p className={hintCls}>Money a staff member borrowed from the school, taken off their pay a bit each month until it is finished.</p>
      {loans.length === 0 ? <p className={hintCls}>No loans recorded.</p> : (
        <ul className="space-y-2">
          {loans.map((loan) => (
            <li key={loan.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
              <span className="font-medium">{loan.employeeName}</span>
              <Badge variant={loan.status === "ACTIVE" ? "warning" : "success"}>
                {loan.status === "ACTIVE" ? "Still repaying" : "Finished"}</Badge>
              <span>Borrowed {formatKobo(loan.principalKobo)} · {formatKobo(loan.monthlyRepaymentKobo)} a month
                from {periodLabel(loan.startPeriod)} · {formatKobo(loan.balanceKobo)} left</span>
              {loan.note ? <span className="w-full text-muted-foreground">{loan.note}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {canProcess && !open ? (
        <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)}>Record a loan</Button>
      ) : null}
      {canProcess && open ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {formError ? <InlineAlert tone="destructive" title="Check the loan">{formError}</InlineAlert> : null}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label><span className={labelCls}>Who borrowed?</span>
              <select required className={inputCls} value={form.employeeId}
                onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
                <option value="">Choose a person</option>
                {employees.map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
              </select></label>
            <label><span className={labelCls}>Amount borrowed (₦)</span>
              <input inputMode="decimal" required className={inputCls} value={form.principalNaira}
                onChange={(e) => setForm({ ...form, principalNaira: e.target.value })} /></label>
            <label><span className={labelCls}>Taken off pay each month (₦)</span>
              <input inputMode="decimal" required className={inputCls} value={form.monthlyNaira}
                onChange={(e) => setForm({ ...form, monthlyNaira: e.target.value })} /></label>
            <label><span className={labelCls}>Repayments start</span>
              <input type="month" required className={inputCls} value={form.startPeriod}
                onChange={(e) => setForm({ ...form, startPeriod: e.target.value })} /></label>
            <label className="sm:col-span-2"><span className={labelCls}>Note (optional)</span>
              <input className={inputCls} value={form.note} placeholder="e.g. Salary advance for school fees"
                onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="min-h-11" disabled={busy === "loan"}>
              {busy === "loan" ? "Saving…" : "Record loan"}</Button>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

function RunsSection({ runs, selectedRun, canProcess, canTransfer, currentUserId, busy, onSelect, onCreate, onRunAction, onExport }: {
  runs: HrPayrollRunDto[]; selectedRun: HrPayrollRunDto | null;
  canProcess: boolean; canTransfer: boolean; currentUserId: string | null; busy: string | null;
  onSelect: (id: string) => Promise<boolean>;
  onCreate: (input: Parameters<typeof createHrPayrollRun>[0]) => Promise<boolean>;
  onRunAction: (key: string, fn: () => Promise<HrPayrollRunDto>, done: string) => Promise<boolean>;
  onExport: (key: string, fn: () => Promise<HrPayrollExportDto>, fallback: string, done: string) => Promise<boolean>;
}) {
  const [period, setPeriod] = useState(currentPeriod());
  const [supplementary, setSupplementary] = useState(false);

  return (
    <section aria-label="Payroll runs" className={sectionCls}>
      <h3 className="font-semibold">Monthly payroll</h3>
      <p className={hintCls}>
        Prepare a draft for the month, check it person by person, then send it for approval.
        A second person should approve it where possible.
      </p>
      {canProcess ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
          e.preventDefault();
          void onCreate({
            period, supplementary,
            idempotencyKey: `hr-payroll-${period}-${Date.now().toString(36)}`,
          });
        }}>
          <label className="w-44"><span className={labelCls}>Month</span>
            <input type="month" required className={inputCls} value={period}
              onChange={(e) => setPeriod(e.target.value)} /></label>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" className="h-5 w-5" checked={supplementary}
              onChange={(e) => setSupplementary(e.target.checked)} />
            Extra run for this month (supplementary)</label>
          <Button type="submit" className="min-h-11" disabled={busy === "run-create" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period)}>
            {busy === "run-create" ? "Preparing…" : "Prepare draft payroll"}</Button>
        </form>
      ) : null}
      {runs.length === 0 ? <p className={hintCls}>No payroll runs yet.</p> : (
        <ul className="space-y-2">
          {runs.map((run) => (
            <li key={run.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
              <span className="font-medium">{periodLabel(run.period)}{run.supplementary ? " (extra run)" : ""}</span>
              <Badge variant={run.status === "PAID" ? "success" : run.status === "PENDING_APPROVAL" ? "warning" : "outline"}>
                {runStatusLabel(run.status)}</Badge>
              <span>Total take-home <strong className="tabular-nums">{formatKobo(run.totalNetKobo)}</strong></span>
              <Button size="sm" variant="outline" className="ml-auto min-h-11" disabled={busy === `open-${run.id}`}
                onClick={() => void onSelect(run.id)}>
                {selectedRun?.id === run.id ? "Open below" : "Open"}</Button>
            </li>
          ))}
        </ul>
      )}
      {selectedRun ? (
        <RunDetail key={selectedRun.id} run={selectedRun} canProcess={canProcess} canTransfer={canTransfer}
          currentUserId={currentUserId} busy={busy} onRunAction={onRunAction} onExport={onExport} />
      ) : null}
    </section>
  );
}

function RunDetail({ run, canProcess, canTransfer, currentUserId, busy, onRunAction, onExport }: {
  run: HrPayrollRunDto; canProcess: boolean; canTransfer: boolean;
  currentUserId: string | null; busy: string | null;
  onRunAction: (key: string, fn: () => Promise<HrPayrollRunDto>, done: string) => Promise<boolean>;
  onExport: (key: string, fn: () => Promise<HrPayrollExportDto>, fallback: string, done: string) => Promise<boolean>;
}) {
  const [expandedLineId, setExpandedLineId] = useState<string | null>(null);
  const [adjustingLineId, setAdjustingLineId] = useState<string | null>(null);
  const [adjustForm, setAdjustForm] = useState({ bonusNaira: "", otherDeductionNaira: "", note: "" });
  const [adjustError, setAdjustError] = useState<string | null>(null);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [approveNote, setApproveNote] = useState("");
  const [password, setPassword] = useState("");
  const [passwordAsked, setPasswordAsked] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [paymentNote, setPaymentNote] = useState("");

  const isDraft = run.status === "DRAFT";
  const isPending = run.status === "PENDING_APPROVAL";
  const isApproved = run.status === "APPROVED";
  const isPaid = run.status === "PAID";
  // The person who prepared the draft approving it themselves ("solo maker")
  // needs their password as a second check; a different approver does not.
  const soloMaker = currentUserId !== null && run.makerId === currentUserId;
  const showPassword = soloMaker || passwordAsked;
  const flagged = run.lines.filter((l) => l.varianceFlag);
  const totalNhfKobo = run.lines.reduce((sum, l) => sum + l.nhfKobo, 0);
  const totalLoanKobo = run.lines.reduce((sum, l) => sum + l.loanRepaymentKobo, 0);

  function startAdjust(line: HrPayrollRunLineDto) {
    setAdjustForm({
      bonusNaira: koboToNairaInput(line.bonusKobo),
      otherDeductionNaira: koboToNairaInput(line.otherDeductionKobo),
      note: line.adjustmentNote ?? "",
    });
    setAdjustError(null);
    setAdjustingLineId(line.id);
  }

  async function saveAdjust(line: HrPayrollRunLineDto) {
    const bonusKobo = nairaToKobo(adjustForm.bonusNaira);
    const otherDeductionKobo = nairaToKobo(adjustForm.otherDeductionNaira);
    if (bonusKobo === null || otherDeductionKobo === null) {
      setAdjustError("Enter amounts in naira, for example 10000. Use 0 for none."); return;
    }
    if (adjustForm.note.trim().length < 3) {
      setAdjustError("Say why this pay is being changed — the reason is kept on record."); return;
    }
    setAdjustError(null);
    const ok = await onRunAction(`adjust-${line.id}`,
      () => adjustHrPayrollLine(run.id, line.id, { bonusKobo, otherDeductionKobo, note: adjustForm.note.trim() }),
      `Pay updated for ${line.employeeName}.`);
    if (ok) setAdjustingLineId(null);
  }

  async function approve() {
    const ok = await onRunAction(`approve-${run.id}`,
      () => approveHrPayrollRun(run.id, {
        confirmed: true,
        ...(password ? { currentPassword: password } : {}),
        ...(approveNote.trim() ? { note: approveNote.trim() } : {}),
      }),
      `Payroll for ${periodLabel(run.period)} is approved. Download the bank file below, pay from your bank, then mark it paid.`);
    if (ok) { setPassword(""); setConfirmApprove(false); }
    else if (!showPassword) setPasswordAsked(true);
  }

  return (
    <div className="space-y-4 rounded-md border p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-semibold">{periodLabel(run.period)}{run.supplementary ? " — extra run" : ""}</h4>
        <Badge variant={isPaid ? "success" : isPending ? "warning" : "outline"}>{runStatusLabel(run.status)}</Badge>
        <span className="text-sm text-muted-foreground">{run.lines.length} people</span>
      </div>
      {run.decisionNote ? <p className="text-sm">Approval note: {run.decisionNote}</p> : null}
      {isPaid && run.paymentNote ? <p className="text-sm">Payment note: {run.paymentNote}</p> : null}
      {flagged.length > 0 ? (
        <InlineAlert tone="warning" title="Check these people before approving">
          {flagged.length} {flagged.length === 1 ? "person's" : "people's"} pay looks different from usual
          ({flagged.map((l) => l.employeeName).join(", ")}). The reason is shown on each line below.
        </InlineAlert>
      ) : null}

      <dl className="grid grid-cols-2 gap-2 text-sm lg:grid-cols-4">
        <div className="rounded-md border p-2"><dt className="text-muted-foreground">Total pay before deductions</dt>
          <dd className="font-semibold tabular-nums">{formatKobo(run.totalGrossKobo)}</dd></div>
        <div className="rounded-md border p-2"><dt className="text-muted-foreground">Total deductions</dt>
          <dd className="font-semibold tabular-nums">{formatKobo(run.totalDeductionsKobo)}</dd></div>
        <div className="rounded-md border p-2"><dt className="text-muted-foreground">Total take-home</dt>
          <dd className="font-semibold tabular-nums">{formatKobo(run.totalNetKobo)}</dd></div>
        <div className="rounded-md border p-2"><dt className="text-muted-foreground">School pension share (extra cost)</dt>
          <dd className="font-semibold tabular-nums">{formatKobo(run.totalPensionEmployerKobo)}</dd></div>
      </dl>

      {run.lines.length === 0 ? (
        <p className={hintCls}>Nobody is on this run yet. Set up people&apos;s pay above, then prepare the draft again.</p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full min-w-[760px] text-sm">
            <thead><tr className="border-b text-left">
              <th className="p-2">Person</th><th className="p-2 text-right">Pay before deductions</th>
              <th className="p-2 text-right">Deductions</th><th className="p-2 text-right">Take-home</th>
              <th className="p-2">Days</th><th className="p-2" />
            </tr></thead>
            <tbody>
              {run.lines.map((line) => (
                <Fragment key={line.id}>
                  <tr key={line.id} className="border-b align-top">
                    <td className="p-2">
                      <span className="font-medium">{line.employeeName}</span>
                      {line.departmentName ? <span className="block text-muted-foreground">{line.departmentName}</span> : null}
                      <span className="block text-muted-foreground">
                        {line.bankName ?? "No bank saved"}{line.accountNumberMasked ? ` · ${line.accountNumberMasked}` : ""}
                      </span>
                      {line.varianceFlag ? <Badge variant="warning" className="mt-1 whitespace-normal text-left">{line.varianceFlag}</Badge> : null}
                    </td>
                    <td className="p-2 text-right tabular-nums">{formatKobo(line.grossKobo)}</td>
                    <td className="p-2 text-right tabular-nums">{formatKobo(line.totalDeductionsKobo)}</td>
                    <td className="p-2 text-right font-semibold tabular-nums">{formatKobo(line.netKobo)}</td>
                    <td className="p-2 text-muted-foreground">
                      Paid {line.payableDays} of {line.workingDays} days
                      {line.unpaidLeaveDays > 0 ? <span className="block">{line.unpaidLeaveDays} unpaid leave</span> : null}
                      {line.absentDays > 0 ? <span className="block">{line.absentDays} absent</span> : null}
                      {line.lateDays > 0 ? <span className="block">{line.lateDays} late</span> : null}
                    </td>
                    <td className="p-2">
                      <div className="flex flex-col gap-1">
                        <Button size="sm" variant="outline" className="min-h-11"
                          onClick={() => setExpandedLineId(expandedLineId === line.id ? null : line.id)}>
                          {expandedLineId === line.id ? "Hide details" : "Details"}</Button>
                        {canProcess && isDraft ? (
                          <Button size="sm" variant="outline" className="min-h-11" onClick={() => startAdjust(line)}>
                            Adjust pay</Button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                  {expandedLineId === line.id ? (
                    <tr key={`${line.id}-details`} className="border-b bg-muted/30">
                      <td className="p-3" colSpan={6}>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                          <AmountList title="What they earned" basicKobo={line.basicKobo} items={line.earnings}
                            totalLabel="Total before deductions" totalKobo={line.grossKobo} />
                          <AmountList title="What was taken off" items={line.deductions}
                            totalLabel="Total deductions" totalKobo={line.totalDeductionsKobo} />
                        </div>
                        <p className="mt-2 text-muted-foreground">
                          PAYE {formatKobo(line.payeKobo)} · Pension (staff) {formatKobo(line.pensionEmployeeKobo)} ·
                          Pension (school) {formatKobo(line.pensionEmployerKobo)} · NHF {formatKobo(line.nhfKobo)}
                          {line.loanRepaymentKobo > 0 ? ` · Loan repayment ${formatKobo(line.loanRepaymentKobo)}` : ""}
                          {line.bonusKobo > 0 ? ` · Bonus ${formatKobo(line.bonusKobo)}` : ""}
                          {line.otherDeductionKobo > 0 ? ` · Other deduction ${formatKobo(line.otherDeductionKobo)}` : ""}
                        </p>
                        {line.adjustmentNote ? <p className="mt-1">Adjustment reason: {line.adjustmentNote}</p> : null}
                      </td>
                    </tr>
                  ) : null}
                  {canProcess && isDraft && adjustingLineId === line.id ? (
                    <tr key={`${line.id}-adjust`} className="border-b bg-muted/30">
                      <td className="p-3" colSpan={6}>
                        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void saveAdjust(line); }}>
                          <p className="font-medium">Adjust pay for {line.employeeName} this month only</p>
                          {adjustError ? <InlineAlert tone="destructive" title="Check the adjustment">{adjustError}</InlineAlert> : null}
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                            <label><span className={labelCls}>Bonus or extra pay (₦)</span>
                              <input inputMode="decimal" className={inputCls} value={adjustForm.bonusNaira}
                                onChange={(e) => setAdjustForm({ ...adjustForm, bonusNaira: e.target.value })} /></label>
                            <label><span className={labelCls}>Other deduction (₦)</span>
                              <input inputMode="decimal" className={inputCls} value={adjustForm.otherDeductionNaira}
                                onChange={(e) => setAdjustForm({ ...adjustForm, otherDeductionNaira: e.target.value })} /></label>
                            <label><span className={labelCls}>Reason (kept on record)</span>
                              <input required className={inputCls} value={adjustForm.note}
                                placeholder="e.g. Extra lessons in December"
                                onChange={(e) => setAdjustForm({ ...adjustForm, note: e.target.value })} /></label>
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <Button type="submit" className="min-h-11" disabled={busy === `adjust-${line.id}`}>
                              {busy === `adjust-${line.id}` ? "Saving…" : "Save adjustment"}</Button>
                            <Button type="button" variant="outline" className="min-h-11"
                              onClick={() => setAdjustingLineId(null)}>Cancel</Button>
                          </div>
                        </form>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="rounded-md border p-3 text-sm">
        <h5 className="font-medium">{isApproved || isPaid ? "Money to send on (remittance)" : "Money that would be sent on (remittance)"}</h5>
        <p className={hintCls}>These amounts were taken off pay (plus the school&apos;s pension share). Send each one to the right office after paying staff.</p>
        <dl className="mt-2 space-y-1">
          <div className="flex justify-between gap-2"><dt>PAYE — to your state tax office</dt><dd className="tabular-nums">{formatKobo(run.totalPayeKobo)}</dd></div>
          <div className="flex justify-between gap-2"><dt>Pension — staff share</dt><dd className="tabular-nums">{formatKobo(run.totalPensionEmployeeKobo)}</dd></div>
          <div className="flex justify-between gap-2"><dt>Pension — school share</dt><dd className="tabular-nums">{formatKobo(run.totalPensionEmployerKobo)}</dd></div>
          <div className="flex justify-between gap-2"><dt>NHF — housing fund</dt><dd className="tabular-nums">{formatKobo(totalNhfKobo)}</dd></div>
          {totalLoanKobo > 0 ? (
            <div className="flex justify-between gap-2"><dt>Loan repayments — back to the school</dt><dd className="tabular-nums">{formatKobo(totalLoanKobo)}</dd></div>
          ) : null}
        </dl>
        {(isApproved || isPaid) ? (
          <Button variant="outline" className="mt-3 min-h-11" disabled={busy === `export-remittance-${run.id}`}
            onClick={() => void onExport(`export-remittance-${run.id}`,
              () => exportHrPayrollRemittance(run.id),
              `remittance-${run.period}.csv`,
              "Remittance file downloaded. It lists what to send to the tax office, pension companies and housing fund.")}>
            {busy === `export-remittance-${run.id}` ? "Preparing…" : "Download remittance file (CSV)"}</Button>
        ) : null}
      </div>

      {canProcess && isDraft ? (
        <div className="flex flex-wrap gap-2">
          <Button className="min-h-11" disabled={busy === `submit-${run.id}` || run.lines.length === 0}
            onClick={() => void onRunAction(`submit-${run.id}`, () => submitHrPayrollRun(run.id),
              `Payroll for ${periodLabel(run.period)} has been sent for approval. It can no longer be changed unless it is sent back.`)}>
            {busy === `submit-${run.id}` ? "Sending…" : "Send for approval"}</Button>
          <Button variant="outline" className="min-h-11" disabled={busy === `regenerate-${run.id}`}
            onClick={() => void onRunAction(`regenerate-${run.id}`, () => regenerateHrPayrollRun(run.id),
              "Draft refreshed from the latest pay profiles, leave and attendance. Check the figures again.")}>
            {busy === `regenerate-${run.id}` ? "Refreshing…" : "Refresh draft figures"}</Button>
        </div>
      ) : null}

      {canProcess && isPending ? (
        <div className="space-y-4">
          <form className="space-y-3 rounded-md border p-3" onSubmit={(e) => { e.preventDefault(); void approve(); }}>
            <h5 className="font-medium">Approve this payroll</h5>
            <p className={hintCls}>
              Approving locks these figures. Total take-home is {formatKobo(run.totalNetKobo)} for {run.lines.length} people.
              {soloMaker ? " You prepared this payroll yourself, so enter your password as a second check." : ""}
              {passwordAsked && !soloMaker ? " Approval needs your password — enter it below and try again." : ""}
            </p>
            <label className="flex min-h-11 items-center gap-3 text-sm">
              <input type="checkbox" className="h-5 w-5 shrink-0" checked={confirmApprove}
                onChange={(e) => setConfirmApprove(e.target.checked)} />
              I have checked this payroll and I approve paying these amounts.
            </label>
            {showPassword ? (
              <label className="block max-w-sm"><span className={labelCls}>Your password</span>
                <input type="password" autoComplete="current-password" required className={inputCls} value={password}
                  onChange={(e) => setPassword(e.target.value)} /></label>
            ) : null}
            <label className="block max-w-md"><span className={labelCls}>Note (optional)</span>
              <input className={inputCls} value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)} /></label>
            <Button type="submit" className="min-h-11"
              disabled={busy === `approve-${run.id}` || !confirmApprove || (showPassword && !password)}>
              {busy === `approve-${run.id}` ? "Approving…" : "Approve payroll"}</Button>
          </form>
          <form className="space-y-3 rounded-md border p-3" onSubmit={(e) => {
            e.preventDefault();
            void onRunAction(`reject-${run.id}`, () => rejectHrPayrollRun(run.id, { note: rejectNote.trim() }),
              "Payroll sent back as a draft. The reason you gave is shown on it.");
          }}>
            <h5 className="font-medium">Send it back instead</h5>
            <label className="block max-w-md"><span className={labelCls}>Why is it being sent back?</span>
              <input required minLength={3} className={inputCls} value={rejectNote}
                placeholder="e.g. Mrs Bello's allowance is missing"
                onChange={(e) => setRejectNote(e.target.value)} /></label>
            <Button type="submit" variant="outline" className="min-h-11"
              disabled={busy === `reject-${run.id}` || rejectNote.trim().length < 3}>
              {busy === `reject-${run.id}` ? "Sending back…" : "Send back for correction"}</Button>
          </form>
        </div>
      ) : null}

      {(isApproved || isPaid) ? (
        <div className="space-y-3">
          <h5 className="font-medium">Bank payment file</h5>
          {canTransfer ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" className="min-h-11" disabled={busy === `export-bank-generic-${run.id}`}
                onClick={() => void onExport(`export-bank-generic-${run.id}`,
                  () => exportHrPayrollBank(run.id, "generic"), `bank-payroll-${run.period}.csv`,
                  "Bank file downloaded. Upload it to your bank's bulk payment page, or use it to pay each person.")}>
                {busy === `export-bank-generic-${run.id}` ? "Preparing…" : "Download bank file (standard CSV)"}</Button>
              <Button variant="outline" className="min-h-11" disabled={busy === `export-bank-kobo-${run.id}`}
                onClick={() => void onExport(`export-bank-kobo-${run.id}`,
                  () => exportHrPayrollBank(run.id, "kobo"), `bank-payroll-${run.period}-kobo.csv`,
                  "Bank file downloaded (amounts in kobo, for banks that ask for that format).")}>
                {busy === `export-bank-kobo-${run.id}` ? "Preparing…" : "Download bank file (amounts in kobo)"}</Button>
            </div>
          ) : (
            <p className={hintCls}>Only the owner or an admin can download the bank payment file, because it contains everyone&apos;s account numbers.</p>
          )}
          <p className={hintCls}>The bank file contains full account numbers. Keep it private and delete it from downloads after paying.</p>
        </div>
      ) : null}

      {canProcess && isApproved ? (
        <form className="space-y-3 rounded-md border p-3" onSubmit={(e) => {
          e.preventDefault();
          void onRunAction(`mark-paid-${run.id}`, () => markHrPayrollRunPaid(run.id, { paymentNote: paymentNote.trim() }),
            `Payroll for ${periodLabel(run.period)} is marked as paid. Staff can now see their payslips.`);
        }}>
          <h5 className="font-medium">After you have paid from the bank</h5>
          <label className="block max-w-md"><span className={labelCls}>How was it paid?</span>
            <input required minLength={3} className={inputCls} value={paymentNote}
              placeholder="e.g. GTBank bulk transfer, 28 January"
              onChange={(e) => setPaymentNote(e.target.value)} /></label>
          <Button type="submit" className="min-h-11"
            disabled={busy === `mark-paid-${run.id}` || paymentNote.trim().length < 3}>
            {busy === `mark-paid-${run.id}` ? "Saving…" : "Mark as paid"}</Button>
        </form>
      ) : null}
    </div>
  );
}
