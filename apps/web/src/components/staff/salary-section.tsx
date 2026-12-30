"use client";

import { Landmark, Loader2, Wallet } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { formatKobo } from "@/lib/finance/format";
import { koboToNairaInput, nairaInputToKobo } from "@/lib/finance/naira-input";
import {
  getStaffBankAccount,
  listStaffSalaries,
  removeStaffBankAccount,
  saveStaffBankAccount,
  setStaffSalary,
} from "@/lib/finance/payroll-api";
import { bankAccountFormError, normalizeAccountNumber } from "@/lib/finance/staff-bank-account";
import type { StaffBankAccountDto } from "@school-kit/types";

// A staff member's saved monthly salary (2026-10-19), on their staff page.
// Set here or on the invite form; Finance → Payroll fills "Run payroll"
// from it. Shown only to someone who runs payroll (payroll.process): what a
// colleague earns is not every admin's business. Changing it never alters a
// month already on the payroll, and every change is logged.
export function SalarySection({ userId }: { userId: string }) {
  const { permissions } = useAuth();
  const canSee = hasPermission(permissions, "payroll.process");
  // Bank account numbers are owner/admin only (payroll.transfer) — a bursar
  // who runs payroll does not see or change where a salary is paid.
  const canSeeBank = hasPermission(permissions, "payroll.transfer");
  const [saved, setSaved] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all = await listStaffSalaries();
      setSaved(all.find((s) => s.userId === userId)?.monthlyGross ?? null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load the salary.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (canSee) void load();
  }, [canSee, load]);

  if (!canSee && !canSeeBank) return null;

  async function save() {
    const kobo = nairaInputToKobo(value);
    if (kobo === null) {
      setError("Enter an amount in naira, like 150000 or 150,000.50.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const result = await setStaffSalary(userId, { monthlyGross: kobo });
      setSaved(result.monthlyGross);
      setEditing(false);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not save the salary.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
    {canSee ? (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Monthly salary</h2>
      <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading…
          </div>
        ) : editing ? (
          <div className="flex flex-col gap-2">
            <label htmlFor={inputId} className="text-sm font-medium">
              Monthly salary in naira
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id={inputId}
                inputMode="decimal"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder="e.g. 150,000"
                className="sm:max-w-xs"
              />
              <div className="flex gap-2">
                <Button size="sm" onClick={() => void save()} disabled={saving}>
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                  Save
                </Button>
                <Button size="sm" variant="outline" onClick={() => setEditing(false)} disabled={saving}>
                  Cancel
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">{saved !== null ? formatKobo(saved) : "Not set"}</span>
              <span className="text-xs text-muted-foreground">
                Filled in for you when you run payroll under{" "}
                <Link href="/finance/payroll" className="underline underline-offset-2">
                  Bursary → Payroll
                </Link>
                . Changing it does not change a month already on the payroll.
              </span>
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setValue(saved !== null ? koboToNairaInput(saved) : "");
                setError(null);
                setEditing(true);
              }}
            >
              <Wallet className="h-4 w-4" />
              {saved !== null ? "Change salary" : "Set salary"}
            </Button>
          </div>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </div>
    </section>
    ) : null}
    {canSeeBank ? <BankAccountSection userId={userId} /> : null}
    </>
  );
}

// Where this staff member's salary is paid (2026-12-30): bank name,
// 10-digit account number and name on the account, on their payroll
// profile. Owner/admin only; the saved number is only ever shown masked
// (last 4). Saving needs no payment provider — a school paying from its
// own bank app reads the masked details here and the full number from the
// staff member; a Paystack transfer still requires a verified account.
function BankAccountSection({ userId }: { userId: string }) {
  const [saved, setSaved] = useState<StaffBankAccountDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ bankName: "", accountNumber: "", accountName: "" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const bankId = useId();
  const numberId = useId();
  const nameId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setSaved(await getStaffBankAccount(userId));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not load the bank account.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    const formError = bankAccountFormError(form);
    if (formError) { setError(formError); return; }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveStaffBankAccount({
        userId,
        bankName: form.bankName.trim(),
        accountNumber: normalizeAccountNumber(form.accountNumber.trim()),
        accountName: form.accountName.trim(),
      });
      setSaved(result);
      setEditing(false);
      setNotice("Bank account saved. Only the last 4 digits are ever shown here.");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not save the bank account.");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!saved) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await removeStaffBankAccount(saved.id);
      setSaved({ ...saved, active: false });
      setNotice("Bank account removed from payroll. The record is kept for audit.");
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not remove the bank account.");
    } finally {
      setSaving(false);
    }
  }

  const active = saved?.active ? saved : null;

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        Bank account for salary
      </h2>
      <div className="flex flex-col gap-3 rounded-md border bg-card p-4">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading…
          </div>
        ) : editing ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={bankId} className="text-sm font-medium">Bank name</label>
              <Input id={bankId} value={form.bankName} placeholder="e.g. GTBank"
                onChange={(e) => setForm({ ...form, bankName: e.target.value })} className="sm:max-w-xs" />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={numberId} className="text-sm font-medium">Account number (10 digits)</label>
              <Input id={numberId} inputMode="numeric" autoComplete="off" value={form.accountNumber}
                placeholder="0123456789"
                onChange={(e) => setForm({ ...form, accountNumber: e.target.value })} className="sm:max-w-xs" />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-sm font-medium">Name on the account</label>
              <Input id={nameId} value={form.accountName} placeholder="Exactly as the bank has it"
                onChange={(e) => setForm({ ...form, accountName: e.target.value })} className="sm:max-w-xs" />
            </div>
            <p className="text-xs text-muted-foreground">
              Only the school owner and admins can see or change this. After saving, only the
              last 4 digits are shown.
            </p>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => void save()} disabled={saving}>
                {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                Save bank account
              </Button>
              <Button size="sm" variant="outline" onClick={() => setEditing(false)} disabled={saving}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">
                {active
                  ? `${active.bankName ?? "Bank"} · ${active.accountNumberMasked}`
                  : "No bank account saved"}
              </span>
              <span className="text-xs text-muted-foreground">
                {active
                  ? `${active.accountName}${active.verified ? " · verified for transfer" : " · for payment from your bank"}`
                  : "Add the bank name, account number and name on the account so salary can be paid without asking again each month."}
              </span>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={saving}
                onClick={() => {
                  setForm({
                    bankName: active?.bankName ?? "",
                    accountNumber: "",
                    accountName: active?.accountName ?? "",
                  });
                  setError(null);
                  setNotice(null);
                  setEditing(true);
                }}>
                <Landmark className="h-4 w-4" />
                {active ? "Change bank account" : "Add bank account"}
              </Button>
              {active ? (
                <Button size="sm" variant="outline" disabled={saving} onClick={() => void remove()}>
                  Remove
                </Button>
              ) : null}
            </div>
          </div>
        )}
        {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </div>
    </section>
  );
}
