"use client";

import { FileText, Loader2, PlusCircle, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { payrollStatusLabel, type PayrollItemDto, type StaffBankAccountDto, type UserListItemDto } from "@school-kit/types";
import Link from "next/link";

import { PayrollFormModal } from "@/components/finance/payroll-form-modal";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { formatKobo } from "@/lib/finance/format";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import {
  approvePayrollItem,
  createPayrollItem,
  generatePayslip,
  listPayroll,
  listStaffBankAccounts,
  listStaffSalaries,
  transferPayrollItem,
} from "@/lib/finance/payroll-api";
import { listStaff } from "@/lib/staff/staff-api";
import { nairaInputToKobo } from "@/lib/finance/naira-input";
import { hasPermission } from "@/lib/auth/has-permission";

// /finance/payroll — Phase 3 / Payroll CP3 (run without money movement) +
// CP4b (Paystack staff salary transfers). No prior payroll UI existed
// (CP3/CP4a were API-only) — this page covers the full lifecycle: create
// (DRAFT) -> approve (APPROVED) -> generate payslip -> transfer (PROCESSING)
// -> PAID/FAILED (resolved by the transfer.success/failed/reversed webhook,
// not by this page — see the poll below).
//
// One screen, not two (same "flat ledger" precedent as /finance/expenses):
// a staff member's bank name + masked account number live on their staff
// page (owner/admin only, 2026-12-30); this page shows the masked account
// beside each payroll item so a missing account is visible before transfer,
// and links to the staff page to add one. Names resolve client-side from
// listStaff() against PayrollItemDto.userId (a plain FK, no server include).
function currentPeriod(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// "outline" for APPROVED (rather than "default"/primary) so it stays visually
// distinct from PAID's "success" — both would otherwise render in the same
// emerald family and make the two statuses hard to tell apart at a glance.
const STATUS_VARIANTS: Record<string, BadgeProps["variant"]> = {
  DRAFT: "muted",
  APPROVED: "outline",
  PROCESSING: "warning",
  PAID: "success",
  FAILED: "destructive",
};

export default function PayrollPage() {
  const { permissions } = useAuth();
  const canTransfer = hasPermission(permissions, "payroll.transfer");
  const canProcess = hasPermission(permissions, "payroll.process");

  const [period, setPeriod] = useState(currentPeriod());
  const [staff, setStaff] = useState<UserListItemDto[]>([]);
  const [items, setItems] = useState<PayrollItemDto[]>([]);
  // Each staff member's saved monthly salary, kobo (2026-10-19): the
  // "Run payroll" form fills its gross from here.
  const [salaries, setSalaries] = useState<Map<string, number>>(new Map());
  // Masked bank account per staff member (owner/admin only); absent = none saved.
  const [bankAccounts, setBankAccounts] = useState<Map<string, StaffBankAccountDto>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [staffList, payrollItems] = await Promise.all([
        staff.length ? Promise.resolve(staff) : listStaff(),
        listPayroll({ period }),
      ]);
      setStaff(staffList);
      setItems(payrollItems);
      if (canProcess) {
        const saved = await listStaffSalaries().catch(() => []);
        setSalaries(new Map(saved.map((x) => [x.userId, x.monthlyGross])));
      }
      if (canTransfer) {
        const accounts = await listStaffBankAccounts().catch(() => []);
        setBankAccounts(new Map(accounts.filter((a) => a.active).map((a) => [a.userId, a])));
      }
    } catch (e) {
      logFinanceError("listPayroll", e);
      setError(financeErrorMessage(e));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  // While any item is PROCESSING, poll the list every 4s so a PAID/FAILED
  // resolution from the transfer.success/failed/reversed webhook shows up
  // without a manual refresh.
  useEffect(() => {
    const anyProcessing = items.some((i) => i.status === "PROCESSING");
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (anyProcessing) {
      pollRef.current = setInterval(() => {
        void listPayroll({ period })
          .then(setItems)
          .catch((e) => {
            logFinanceError("pollPayroll", e);
            setError(financeErrorMessage(e));
          });
      }, 4000);
    }
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [items, period]);

  const staffName = (userId: string) => {
    const s = staff.find((u) => u.id === userId);
    return s ? `${s.firstName} ${s.lastName}` : "Unknown staff";
  };

  async function handleCreate(values: {
    userId: string;
    period: string;
    grossSalaryNaira: string;
    deductions: { name: string; amountNaira: string }[];
  }) {
    // String arithmetic to kobo (nairaInputToKobo), never a float: this used
    // Math.round(parseFloat(x) * 100), against CLAUDE.md's money rule.
    const grossSalary = nairaInputToKobo(values.grossSalaryNaira);
    if (grossSalary === null) throw new Error("Enter the gross salary in naira, like 150000 or 150,000.50.");
    const deductions = values.deductions.map((d) => {
      const amount = nairaInputToKobo(d.amountNaira);
      if (amount === null) throw new Error(`Enter the amount for "${d.name.trim()}" in naira.`);
      return { name: d.name.trim(), amount };
    });
    const created = await createPayrollItem({
      userId: values.userId,
      period: values.period,
      grossSalary,
      deductions,
    });
    if (created.period === period) {
      setItems((prev) => [created, ...prev]);
    }
    toast.success("Payroll item created.");
    setShowForm(false);
  }

  async function handleApprove(item: PayrollItemDto) {
    setBusyId(item.id);
    try {
      const updated = await approvePayrollItem(item.id);
      setItems((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
      toast.success("Payroll item approved.");
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not approve payroll item.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleGeneratePayslip(item: PayrollItemDto) {
    setBusyId(item.id);
    try {
      const { url } = await generatePayslip(item.id);
      const updated = await listPayroll({ period, userId: item.userId });
      setItems((prev) => prev.map((i) => (i.id === item.id ? (updated.find((u) => u.id === item.id) ?? i) : i)));
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (e) {
      toast.error(
        e instanceof ApiError
          ? e.message
          : "Could not create the payslip. The salary has not been transferred by this step.",
      );
    } finally {
      setBusyId(null);
    }
  }

  async function handleTransfer(item: PayrollItemDto) {
    setBusyId(item.id);
    try {
      const result = await transferPayrollItem(item.id);
      setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: result.status } : i)));
      toast.success("Transfer initiated — awaiting confirmation from Paystack.");
    } catch (e) {
      // Pre-flight failures (INSUFFICIENT_PAYSTACK_BALANCE, NO_BANK_ACCOUNT_ON_FILE,
      // PAYROLL_NOT_APPROVED_FOR_TRANSFER) come back as a ConflictError with a
      // clear operator-facing message — surface it directly, don't paraphrase.
      toast.error(e instanceof ApiError ? e.message : "Could not initiate transfer.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <header className="finance-page-heading flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">Payroll</h1>
          <p className="text-sm text-muted-foreground">
            Run monthly payroll, approve, and transfer staff salaries.
          </p>
        </div>
        <Button size="sm" onClick={() => setShowForm(true)}>
          <PlusCircle className="h-4 w-4" />
          Run payroll
        </Button>
      </header>

      <div className="flex items-center gap-2">
        <label htmlFor="period-filter" className="text-sm font-medium">
          Period
        </label>
        <input
          id="period-filter"
          type="month"
          className="h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
        />
      </div>

      {error && (
        <InlineAlert title="Could not load payroll" action={{ label: "Retry", onClick: () => { setLoading(true); void load(); } }}>
          {error}
        </InlineAlert>
      )}

      {loading && items.length === 0 ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading…
        </div>
      ) : !error && items.length === 0 ? (
        <div className="flex h-32 items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
          No payroll items for this period yet.
        </div>
      ) : items.length > 0 ? (
        <div className="rounded-lg border">
          <Table stackOnMobile>
            <TableHeader>
              <TableRow>
                <TableHead>Staff</TableHead>
                {canTransfer ? <TableHead>Bank account</TableHead> : null}
                <TableHead className="text-right">Gross</TableHead>
                <TableHead className="text-right">Net</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <TableRow key={item.id}>
                  <TableCell>{staffName(item.userId)}</TableCell>
                  {canTransfer ? (
                    <TableCell>
                      {bankAccounts.get(item.userId) ? (
                        <span className="text-sm">
                          {bankAccounts.get(item.userId)!.bankName ?? "Bank"}
                          <span className="block text-muted-foreground">
                            {bankAccounts.get(item.userId)!.accountNumberMasked} · {bankAccounts.get(item.userId)!.accountName}
                          </span>
                        </span>
                      ) : (
                        <Link href={`/staff/${item.userId}`} className="text-sm underline underline-offset-2">
                          No account — add one
                        </Link>
                      )}
                    </TableCell>
                  ) : null}
                  <TableCell className="text-right tabular-nums">{formatKobo(item.grossSalary)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatKobo(item.netSalary)}</TableCell>
                  <TableCell>
                    <Badge variant={STATUS_VARIANTS[item.status]}>
                      {item.status === "PROCESSING" ? "Processing…" : payrollStatusLabel[item.status]}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-2">
                      {item.status === "DRAFT" && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId === item.id}
                          onClick={() => void handleApprove(item)}
                        >
                          {busyId === item.id && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                          Approve
                        </Button>
                      )}
                      {(item.status === "APPROVED" || item.status === "PAID") && item.payslipUrl && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => window.open(item.payslipUrl ?? "", "_blank", "noopener,noreferrer")}
                        >
                          <FileText className="h-3.5 w-3.5" />
                          View payslip
                        </Button>
                      )}
                      {(item.status === "APPROVED" || item.status === "PAID") && !item.payslipUrl && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busyId === item.id}
                          onClick={() => void handleGeneratePayslip(item)}
                        >
                          {busyId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <FileText className="h-3.5 w-3.5" />
                          )}
                          Create payslip
                        </Button>
                      )}
                      {item.status === "APPROVED" && canTransfer && (
                        <Button
                          size="sm"
                          disabled={busyId === item.id}
                          onClick={() => void handleTransfer(item)}
                        >
                          {busyId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Send className="h-3.5 w-3.5" />
                          )}
                          Transfer salary
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      <PayrollFormModal
        open={showForm}
        onClose={() => setShowForm(false)}
        staff={staff}
        salaries={salaries}
        defaultPeriod={period}
        onSubmit={handleCreate}
      />
    </div>
  );
}
