"use client";

// Bursary student-credit UI (docs/modules/student-credit.md §6): balance,
// ledger history, grant-from-unapplied, apply, manual grant/adjust,
// refund-out, reversal, wrong-account correction and auto-apply config.
//
// Flag discipline: with the `student-credit` switch off and no ledger
// entries the page is a blocked notice with no forms; with entries, the
// ledger plus refund-out/reversal stay reachable so credit is never
// stranded. Adjust forms render only when the server says this caller
// canAdjust (bursar by default; an admin can switch it off in Settings →
// Finance visibility) — and the server re-checks every request anyway.
// Balances are always the API's figures; nothing is computed here.

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { PiggyBank, Search } from "lucide-react";

import {
  formatKobo,
  invoiceStatusLabel,
  type InvoiceStatus,
  type PaymentDto,
  type StudentCreditAutoApplyMode,
  type StudentCreditBalanceDto,
  type StudentCreditConfigDto,
  type StudentCreditEntryDto,
  type StudentFinanceRowDto,
  type StudentFinanceSearchResultDto,
} from "@school-kit/types";

import { ApiError, apiFetch } from "@/lib/api-client";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { financeErrorMessage, logFinanceError } from "@/lib/finance/error-copy";
import { koboToNairaInput, nairaInputToKobo } from "@/lib/finance/naira-input";
import { listPayments } from "@/lib/finance/payments-api";
import {
  AUTO_APPLY_LABELS,
  PAYMENT_PREFERENCE_LABELS,
  signedKoboLabel,
  studentCreditActions,
  studentCreditEntryLabel,
  studentCreditKindLabel,
  studentCreditReachable,
  studentCreditReference,
} from "@/lib/finance/student-credit";
import {
  adjustStudentCredit,
  applyStudentCredit,
  getStudentCredit,
  getStudentCreditConfig,
  grantStudentCredit,
  manualGrantStudentCredit,
  refundOutStudentCredit,
  reverseStudentCreditEntry,
  setStudentCreditConfig,
  wrongAccountStudentCredit,
} from "@/lib/finance/student-credit-api";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

const SELECT_CLASSES =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";

/** Server copy for credit refusals is deliberate; never mask it as generic. */
function creditErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.message && error.message !== error.code) {
    if (error.code.startsWith("STUDENT_CREDIT") || /student-credit/i.test(error.message)) {
      return error.message;
    }
  }
  return financeErrorMessage(error);
}

function formatDate(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
}

async function searchStudents(query: string): Promise<StudentFinanceRowDto[]> {
  const data = await apiFetch<StudentFinanceSearchResultDto>(
    `/finance/student-balances?${new URLSearchParams({ q: query, page: "1", limit: "10" })}`,
  );
  return data.data;
}

type DialogKind =
  | { kind: "grant"; payment: PaymentDto }
  | { kind: "apply" }
  | { kind: "manual-grant" }
  | { kind: "adjust" }
  | { kind: "refund-out" }
  | { kind: "wrong-account" }
  | { kind: "reverse"; entry: StudentCreditEntryDto };

export function StudentCreditPanel() {
  const { permissions } = useAuth();
  const canRecord = hasPermission(permissions, "payment.record");
  const [config, setConfig] = useState<StudentCreditConfigDto | null>(null);
  const [configError, setConfigError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<StudentFinanceRowDto | null>(null);
  const [credit, setCredit] = useState<StudentCreditBalanceDto | null>(null);
  const [payments, setPayments] = useState<PaymentDto[]>([]);
  const [loadingStudent, setLoadingStudent] = useState(false);
  const [studentError, setStudentError] = useState("");
  const [dialog, setDialog] = useState<DialogKind | null>(null);

  const loadConfig = useCallback(async () => {
    try {
      setConfig(await getStudentCreditConfig());
      setConfigError("");
    } catch (error) {
      logFinanceError("student-credit config", error);
      setConfigError(creditErrorMessage(error));
    }
  }, []);

  useEffect(() => {
    void loadConfig();
  }, [loadConfig]);

  const loadStudent = useCallback(async (row: StudentFinanceRowDto) => {
    setSelected(row);
    setLoadingStudent(true);
    setStudentError("");
    try {
      const [balance, paymentPage] = await Promise.all([
        getStudentCredit(row.studentId),
        listPayments({ studentId: row.studentId, limit: 50 }).catch(() => null),
      ]);
      setCredit(balance);
      setPayments(paymentPage?.data ?? []);
    } catch (error) {
      logFinanceError("student-credit balance", error);
      setCredit(null);
      setPayments([]);
      setStudentError(creditErrorMessage(error));
    } finally {
      setLoadingStudent(false);
    }
  }, []);

  /** After a mutation: refresh config, ledger, payments and invoice row. */
  const refresh = useCallback(async (message: string) => {
    setNotice(message);
    setDialog(null);
    await loadConfig();
    if (selected) {
      const [fresh] = await searchStudents(selected.admissionNumber).catch(() => []);
      await loadStudent(fresh && fresh.studentId === selected.studentId ? fresh : selected);
    }
  }, [loadConfig, loadStudent, selected]);

  if (configError) {
    return (
      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-6">
        <h1 className="text-lg font-semibold sm:text-xl">Student wallet</h1>
        <p role="alert" className="text-sm text-destructive">
          {configError}{" "}
          <button type="button" className="underline" onClick={() => void loadConfig()}>
            Retry
          </button>
        </p>
      </section>
    );
  }

  if (!config) {
    return (
      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-6">
        <h1 className="text-lg font-semibold sm:text-xl">Student wallet</h1>
        <p role="status" className="text-sm text-muted-foreground">Loading student wallet…</p>
      </section>
    );
  }

  if (!studentCreditReachable(config)) {
    return (
      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-6">
        <h1 className="flex items-center gap-2 text-lg font-semibold sm:text-xl">
          <PiggyBank className="size-5 text-primary" aria-hidden /> Student wallet
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Student wallets are switched off for this school, and no student holds
          wallet money yet. Overpayments stay in the unapplied-funds queue exactly
          as before. Payment preference:{" "}
          <strong className="text-foreground">
            {PAYMENT_PREFERENCE_LABELS[config.paymentPreference]}
          </strong>
          .
        </p>
        {config.canConfigureWallet ? (
          <p className="text-sm">
            <Link
              href="/settings/finance/payments"
              className="font-medium text-primary underline underline-offset-2"
            >
              Turn on student wallets in payment settings
            </Link>
          </p>
        ) : (
          <p className="max-w-2xl text-sm text-muted-foreground">
            Ask an owner or admin to turn student wallets on in Settings →
            Finance → Payments.
          </p>
        )}
      </section>
    );
  }

  const actions = studentCreditActions({
    enabled: config.enabled,
    canRecord,
    canAdjust: config.canAdjust,
  });
  const unapplied = payments.filter(
    (p) => p.status === "SUCCESS" && (p.unappliedKobo ?? 0) > 0,
  );
  // Parent wallet top-ups (purpose = WALLET): granted in full on verified
  // success, so they never sit in unapplied — list them explicitly so the
  // bursary can see money parents added ahead of bills.
  const walletTopUps = payments.filter((p) => p.purpose === "WALLET");
  const payableInvoices = selected
    ? [...selected.arrears, ...selected.currentInvoices].filter(
        (invoice) =>
          invoice.balanceKobo > 0 &&
          ["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(invoice.status),
      )
    : [];
  const reversedIds = new Set(
    (credit?.entries ?? []).map((entry) => entry.reversesEntryId).filter(Boolean),
  );

  return (
    <div className="grid min-w-0 gap-4">
      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-6">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold sm:text-xl">
            <PiggyBank className="size-5 text-primary" aria-hidden /> Student wallet
          </h1>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Money held for a student — an overpayment, or a parent wallet top-up paid
            ahead of future bills — kept on their account and applied to a later
            invoice, refunded, or moved if it was paid for the wrong child. Every
            movement is recorded on the ledger below.
          </p>
        </div>
        {!config.enabled && (
          <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
            Student wallets are switched off for this school, so no new credit can be added
            or applied. Existing balances stay visible here and can still be refunded or
            reversed, so no family&apos;s money is stranded.
          </p>
        )}
        {notice && (
          <p role="status" className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100">
            {notice}
          </p>
        )}
        <p className="text-sm text-muted-foreground">
          Wallet:{" "}
          <strong className="text-foreground">{config.enabled ? "On" : "Off"}</strong>
          {" · "}Payment preference:{" "}
          <strong className="text-foreground">
            {PAYMENT_PREFERENCE_LABELS[config.paymentPreference]}
          </strong>
          {config.canConfigureWallet && (
            <>
              {" · "}
              <Link
                href="/settings/finance/payments"
                className="font-medium text-primary underline underline-offset-2"
              >
                Change in payment settings
              </Link>
            </>
          )}
        </p>
        <AutoApplyConfig config={config} canConfigure={actions.canConfigure} onSaved={refresh} />
      </section>

      <StudentPicker onSelect={(row) => void loadStudent(row)} selectedId={selected?.studentId} />

      {selected && (
        <section aria-label={`Credit for ${selected.name}`} className="grid min-w-0 gap-4 rounded-xl border bg-card p-4 sm:p-6">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="break-words text-base font-semibold sm:text-lg">{selected.name}</h2>
              <p className="text-sm text-muted-foreground">
                {selected.admissionNumber}
                {selected.className ? ` · ${selected.className}` : ""}
              </p>
            </div>
            <div className="text-right">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Credit balance
              </p>
              <p className="text-xl font-bold tabular-nums">
                {credit ? formatKobo(credit.balanceKobo) : "—"}
              </p>
            </div>
          </header>

          {loadingStudent && <p role="status" className="text-sm">Loading credit…</p>}
          {studentError && (
            <p role="alert" className="text-sm text-destructive">
              {studentError}{" "}
              <button type="button" className="underline" onClick={() => void loadStudent(selected)}>
                Retry
              </button>
            </p>
          )}

          {credit && !loadingStudent && (
            <>
              <div className="flex flex-wrap gap-2">
                {actions.canGrantOrApply && (
                  <Button
                    type="button"
                    disabled={credit.balanceKobo <= 0 || payableInvoices.length === 0}
                    onClick={() => setDialog({ kind: "apply" })}
                  >
                    Apply credit to an invoice
                  </Button>
                )}
                {actions.canAdjustWhileOn && (
                  <>
                    <Button type="button" variant="outline" onClick={() => setDialog({ kind: "manual-grant" })}>
                      Add credit manually
                    </Button>
                    <Button type="button" variant="outline" onClick={() => setDialog({ kind: "adjust" })}>
                      Adjust balance
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={credit.balanceKobo <= 0 && unapplied.length === 0}
                      onClick={() => setDialog({ kind: "wrong-account" })}
                    >
                      Move to another student
                    </Button>
                  </>
                )}
                {actions.canRefundOrReverse && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={credit.balanceKobo <= 0}
                    onClick={() => setDialog({ kind: "refund-out" })}
                  >
                    Refund credit to payer
                  </Button>
                )}
              </div>
              {actions.canGrantOrApply && credit.balanceKobo > 0 && payableInvoices.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No open invoice to apply this credit to yet. It stays on the
                  student&apos;s account until one is issued.
                </p>
              )}
              {!config.canAdjust && canRecord && (
                <p className="text-sm text-muted-foreground">
                  Manual adjustments, refunds and wrong-account moves are switched off for
                  your role. An owner or admin can switch them on in Settings → Finance
                  visibility.
                  {config.enabled
                    ? " Granting unapplied funds and applying credit still work."
                    : ""}
                </p>
              )}

              {unapplied.length > 0 && (
                <section aria-label="Unapplied funds" className="grid gap-2">
                  <h3 className="text-sm font-semibold">Unapplied funds on payments</h3>
                  <ul className="divide-y rounded-lg border">
                    {unapplied.map((payment) => (
                      <li key={payment.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                        <span className="min-w-0 break-words">
                          {payment.receiptNumber ?? payment.reference ?? "Payment"}
                          {payment.paidAt ? ` · ${formatDate(payment.paidAt)}` : ""} ·{" "}
                          <strong className="tabular-nums">{formatKobo(payment.unappliedKobo ?? 0)}</strong>{" "}
                          unapplied
                        </span>
                        {actions.canGrantOrApply && (
                          <Button type="button" size="sm" variant="outline" onClick={() => setDialog({ kind: "grant", payment })}>
                            Hold as credit
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {walletTopUps.length > 0 && (
                <section aria-label="Wallet top-ups" className="grid gap-2">
                  <h3 className="text-sm font-semibold">Wallet top-ups</h3>
                  <ul className="divide-y rounded-lg border">
                    {walletTopUps.map((payment) => (
                      <li key={payment.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                        <span className="min-w-0 break-words">
                          Parent wallet top-up
                          {payment.paidAt ? ` · ${formatDate(payment.paidAt)}` : ` · ${formatDate(payment.createdAt)}`}
                          {" · "}
                          <strong className="tabular-nums">{formatKobo(payment.amount)}</strong>
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {payment.status === "SUCCESS"
                            ? "Added to wallet"
                            : payment.status === "PENDING"
                              ? "Checkout not completed yet"
                              : payment.status === "REVERSED"
                                ? "Refunded / reversed"
                                : "Not completed"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section aria-label="Credit ledger" className="grid gap-2">
                <h3 className="text-sm font-semibold">Credit history</h3>
                {credit.entries.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No credit movements for this student yet.
                  </p>
                ) : (
                  <ul className="divide-y rounded-lg border">
                    {credit.entries.map((entry) => (
                      <li key={entry.id} className="grid gap-1 px-3 py-2 text-sm">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="min-w-0 break-words font-medium">
                            {studentCreditEntryLabel(entry)}
                          </span>
                          <span className="tabular-nums font-semibold">
                            {signedKoboLabel(entry.amountKobo, formatKobo)}
                          </span>
                        </div>
                        <p className="break-words text-xs text-muted-foreground">
                          {formatDate(entry.createdAt)}
                          {entry.reason ? ` · ${entry.reason}` : ""}
                          {reversedIds.has(entry.id) ? " · Reversed" : ""}
                        </p>
                        {actions.canRefundOrReverse &&
                          (entry.kind === "GRANT" || entry.kind === "APPLY") &&
                          !reversedIds.has(entry.id) && (
                            <div>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="h-auto min-h-9 px-2 text-destructive"
                                onClick={() => setDialog({ kind: "reverse", entry })}
                              >
                                Reverse this entry
                              </Button>
                            </div>
                          )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </section>
      )}

      {dialog && selected && credit && (
        <CreditActionDialog
          dialog={dialog}
          student={selected}
          credit={credit}
          payableInvoices={payableInvoices}
          unapplied={unapplied}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
    </div>
  );
}

function AutoApplyConfig({
  config,
  canConfigure,
  onSaved,
}: {
  config: StudentCreditConfigDto;
  canConfigure: boolean;
  onSaved: (message: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<StudentCreditAutoApplyMode>(config.autoApply);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setMode(config.autoApply), [config.autoApply]);

  if (!canConfigure) {
    return (
      <p className="text-sm text-muted-foreground">
        Auto-apply: <strong className="text-foreground">{AUTO_APPLY_LABELS[config.autoApply]}</strong>
      </p>
    );
  }
  return (
    <form
      className="grid max-w-2xl gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        setSaving(true);
        setError("");
        void setStudentCreditConfig({ autoApply: mode })
          .then(() => onSaved(`Auto-apply saved: ${AUTO_APPLY_LABELS[mode]}.`))
          .catch((cause: unknown) => {
            logFinanceError("student-credit config save", cause);
            setError(creditErrorMessage(cause));
          })
          .finally(() => setSaving(false));
      }}
    >
      <label className="grid gap-1 text-sm font-medium">
        When a new invoice is issued
        <select
          className={SELECT_CLASSES}
          value={mode}
          onChange={(event) => setMode(event.target.value as StudentCreditAutoApplyMode)}
        >
          {(Object.keys(AUTO_APPLY_LABELS) as StudentCreditAutoApplyMode[]).map((value) => (
            <option key={value} value={value}>{AUTO_APPLY_LABELS[value]}</option>
          ))}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">
        Auto-apply only runs while the student wallet is switched on for this school. You can
        set it in advance; nothing moves until then.
      </p>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div>
        <Button type="submit" variant="outline" disabled={saving || mode === config.autoApply}>
          {saving ? "Saving…" : "Save auto-apply setting"}
        </Button>
      </div>
    </form>
  );
}

function StudentPicker({
  onSelect,
  selectedId,
}: {
  onSelect: (row: StudentFinanceRowDto) => void;
  selectedId?: string;
}) {
  const [text, setText] = useState("");
  const [results, setResults] = useState<StudentFinanceRowDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const query = text.trim();
    if (!query) {
      setResults(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      void searchStudents(query)
        .then((rows) => { if (!cancelled) setResults(rows); })
        .catch((cause: unknown) => {
          if (!cancelled) {
            logFinanceError("student-credit search", cause);
            setError(creditErrorMessage(cause));
          }
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [text]);

  return (
    <section aria-label="Find a student" className="grid gap-3 rounded-xl border bg-card p-4 sm:p-6">
      <label className="grid max-w-2xl gap-2 text-sm font-medium">
        <span className="flex items-center gap-2">
          <Search className="size-4 text-primary" aria-hidden /> Student name or admission number
        </span>
        <Input
          type="search"
          placeholder="Search by name or admission number"
          value={text}
          maxLength={80}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {loading && <p role="status" className="text-sm">Searching students…</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {results?.length === 0 && !loading && (
        <p className="text-sm text-muted-foreground">No students match your search.</p>
      )}
      {results && results.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {results.map((row) => (
            <li key={row.studentId}>
              <button
                type="button"
                aria-current={row.studentId === selectedId ? "true" : undefined}
                className="flex min-h-11 w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(row)}
              >
                <span className="min-w-0 break-words">
                  <strong>{row.name}</strong>{" "}
                  <span className="text-muted-foreground">
                    {row.admissionNumber}{row.className ? ` · ${row.className}` : ""}
                  </span>
                </span>
                <span className="tabular-nums text-muted-foreground">
                  {row.hasOpenInvoices ? `${formatKobo(row.outstandingKobo)} outstanding` : "No open invoice"}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CreditActionDialog({
  dialog,
  student,
  credit,
  payableInvoices,
  unapplied,
  onClose,
  onDone,
}: {
  dialog: DialogKind;
  student: StudentFinanceRowDto;
  credit: StudentCreditBalanceDto;
  payableInvoices: StudentFinanceRowDto["currentInvoices"];
  unapplied: PaymentDto[];
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}) {
  // One idempotency reference per opened form: a retry after a lost
  // response replays the original entry instead of moving money twice.
  const referenceRef = useRef(studentCreditReference(dialog.kind));
  const [amount, setAmount] = useState(() => {
    if (dialog.kind === "grant") return koboToNairaInput(dialog.payment.unappliedKobo ?? 0);
    if (dialog.kind === "apply" && payableInvoices[0]) {
      return koboToNairaInput(Math.min(credit.balanceKobo, payableInvoices[0].balanceKobo));
    }
    if (dialog.kind === "refund-out" || dialog.kind === "wrong-account") {
      return koboToNairaInput(credit.balanceKobo);
    }
    return "";
  });
  const [invoiceId, setInvoiceId] = useState(payableInvoices[0]?.invoiceId ?? "");
  const [direction, setDirection] = useState<"add" | "remove">("add");
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [target, setTarget] = useState<StudentFinanceRowDto | null>(null);
  const [sourcePaymentId, setSourcePaymentId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const titles: Record<DialogKind["kind"], string> = {
    grant: "Hold unapplied funds as credit",
    apply: "Apply credit to an invoice",
    "manual-grant": "Add credit manually",
    adjust: "Adjust credit balance",
    "refund-out": "Refund credit to payer",
    "wrong-account": "Move credit to another student",
    reverse: "Reverse this credit entry",
  };
  const reasonRequired = ["manual-grant", "adjust", "refund-out", "wrong-account"].includes(dialog.kind);
  const amountRequired = dialog.kind !== "reverse";

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const amountKobo = amountRequired ? nairaInputToKobo(amount) : null;
    if (amountRequired && amountKobo === null) {
      setError("Enter an amount in naira, for example 5000 or 5,000.50.");
      return;
    }
    if (reasonRequired && !reason.trim()) {
      setError("A reason is required and is recorded on the ledger.");
      return;
    }
    if (dialog.kind === "wrong-account" && !target) {
      setError("Choose the student this money was meant for.");
      return;
    }
    if (dialog.kind === "wrong-account" && !evidence.trim()) {
      setError("Add the payer evidence — receipt, bank reference or screenshot note.");
      return;
    }
    setSubmitting(true);
    setError("");
    const reference = referenceRef.current;
    try {
      let message: string;
      switch (dialog.kind) {
        case "grant": {
          const result = await grantStudentCredit(student.studentId, {
            paymentId: dialog.payment.id,
            amountKobo: amountKobo!,
            reference,
            reason: reason.trim() || undefined,
          });
          message = `${formatKobo(amountKobo!)} held as credit for ${student.name}. New balance ${formatKobo(result.balanceKobo)}.`;
          break;
        }
        case "apply": {
          const result = await applyStudentCredit(student.studentId, {
            invoiceId,
            amountKobo: amountKobo!,
            reference,
            reason: reason.trim() || undefined,
          });
          message = `${formatKobo(result.appliedKobo)} of credit applied for ${student.name}. Invoice is now ${invoiceStatusLabel[result.invoiceStatus as InvoiceStatus] ?? result.invoiceStatus}; credit balance ${formatKobo(result.balanceKobo)}.`;
          break;
        }
        case "manual-grant": {
          const result = await manualGrantStudentCredit(student.studentId, {
            amountKobo: amountKobo!, reference, reason: reason.trim(),
          });
          message = `${formatKobo(amountKobo!)} credit added for ${student.name}. New balance ${formatKobo(result.balanceKobo)}.`;
          break;
        }
        case "adjust": {
          const signed = direction === "add" ? amountKobo! : -amountKobo!;
          const result = await adjustStudentCredit(student.studentId, {
            amountKobo: signed, reference, reason: reason.trim(),
          });
          message = `Credit ${direction === "add" ? "increased" : "reduced"} by ${formatKobo(amountKobo!)} for ${student.name}. New balance ${formatKobo(result.balanceKobo)}.`;
          break;
        }
        case "refund-out": {
          const result = await refundOutStudentCredit(student.studentId, {
            amountKobo: amountKobo!, reference, reason: reason.trim(),
          });
          message = `${formatKobo(amountKobo!)} recorded as refunded to the payer for ${student.name}. New balance ${formatKobo(result.balanceKobo)}. Pay the family through your usual channel — this records it, it does not send money.`;
          break;
        }
        case "wrong-account": {
          const result = await wrongAccountStudentCredit({
            sourceStudentId: student.studentId,
            targetStudentId: target!.studentId,
            amountKobo: amountKobo!,
            reference,
            sourcePaymentId: sourcePaymentId || undefined,
            reason: reason.trim(),
            evidenceNote: evidence.trim(),
          });
          message = `${formatKobo(amountKobo!)} moved from ${student.name} to ${target!.name}. Balances: ${student.name} ${formatKobo(result.sourceBalanceKobo)}, ${target!.name} ${formatKobo(result.targetBalanceKobo)}.`;
          break;
        }
        case "reverse": {
          const result = await reverseStudentCreditEntry(dialog.entry.id, {
            reference,
            reason: reason.trim() || undefined,
          });
          message = `Entry reversed for ${student.name}. New balance ${formatKobo(result.balanceKobo)}.`;
          break;
        }
      }
      await onDone(message);
    } catch (cause) {
      logFinanceError(`student-credit ${dialog.kind}`, cause);
      setError(creditErrorMessage(cause));
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !submitting) onClose(); }}>
      <DialogContent className="max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-xl">
        <DialogHeader className="pr-10 text-left">
          <DialogTitle className="break-words leading-snug">{titles[dialog.kind]}</DialogTitle>
          <DialogDescription className="break-words">
            {student.name} · {student.admissionNumber} · credit balance{" "}
            {formatKobo(credit.balanceKobo)}. This is recorded on the ledger with your
            name; it cannot be edited afterwards, only reversed.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={(event) => void submit(event)}>
          {dialog.kind === "grant" && (
            <p className="text-sm text-muted-foreground">
              {formatKobo(dialog.payment.unappliedKobo ?? 0)} is unapplied on this
              payment. Holding it as credit keeps it on {student.name}&apos;s account for
              a later invoice instead of the reconciliation queue.
            </p>
          )}
          {dialog.kind === "reverse" && (
            <p className="text-sm text-muted-foreground">
              {studentCreditKindLabel(dialog.entry.kind)} ·{" "}
              {signedKoboLabel(dialog.entry.amountKobo, formatKobo)} ·{" "}
              {formatDate(dialog.entry.createdAt)}. Reversing adds the opposite entry;
              the original stays on the ledger.
            </p>
          )}
          {dialog.kind === "apply" && (
            <label className="grid gap-1 text-sm font-medium">
              Invoice
              <select
                className={SELECT_CLASSES}
                value={invoiceId}
                onChange={(event) => {
                  setInvoiceId(event.target.value);
                  const invoice = payableInvoices.find((row) => row.invoiceId === event.target.value);
                  if (invoice) {
                    setAmount(koboToNairaInput(Math.min(credit.balanceKobo, invoice.balanceKobo)));
                  }
                }}
              >
                {payableInvoices.map((invoice) => (
                  <option key={invoice.invoiceId} value={invoice.invoiceId}>
                    {invoice.termName} · {invoice.academicYearLabel}
                    {invoice.supplementary ? " · Supplementary" : ""} —{" "}
                    {formatKobo(invoice.balanceKobo)} outstanding
                  </option>
                ))}
              </select>
            </label>
          )}
          {dialog.kind === "adjust" && (
            <label className="grid gap-1 text-sm font-medium">
              Adjustment
              <select
                className={SELECT_CLASSES}
                value={direction}
                onChange={(event) => setDirection(event.target.value as "add" | "remove")}
              >
                <option value="add">Add to the balance</option>
                <option value="remove">Remove from the balance</option>
              </select>
            </label>
          )}
          {amountRequired && (
            <label className="grid gap-1 text-sm font-medium">
              Amount (₦)
              <Input
                inputMode="decimal"
                placeholder="e.g. 5000"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
              />
            </label>
          )}
          {dialog.kind === "wrong-account" && (
            <>
              <TargetStudentPicker
                excludeStudentId={student.studentId}
                target={target}
                onSelect={setTarget}
              />
              {unapplied.length > 0 && (
                <label className="grid gap-1 text-sm font-medium">
                  Source payment (if the money is still unapplied)
                  <select
                    className={SELECT_CLASSES}
                    value={sourcePaymentId}
                    onChange={(event) => setSourcePaymentId(event.target.value)}
                  >
                    <option value="">Money is already held as credit</option>
                    {unapplied.map((payment) => (
                      <option key={payment.id} value={payment.id}>
                        {payment.receiptNumber ?? payment.reference ?? "Payment"} —{" "}
                        {formatKobo(payment.unappliedKobo ?? 0)} unapplied
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="grid gap-1 text-sm font-medium">
                Payer evidence
                <Input
                  placeholder="Receipt number, bank reference, or screenshot note"
                  value={evidence}
                  maxLength={1000}
                  onChange={(event) => setEvidence(event.target.value)}
                  required
                />
              </label>
            </>
          )}
          <label className="grid gap-1 text-sm font-medium">
            Reason{reasonRequired ? "" : " (optional)"}
            <Input
              placeholder="Why is this being done?"
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              required={reasonRequired}
            />
          </label>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Recording…" : `Confirm — ${titles[dialog.kind].toLowerCase()}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TargetStudentPicker({
  excludeStudentId,
  target,
  onSelect,
}: {
  excludeStudentId: string;
  target: StudentFinanceRowDto | null;
  onSelect: (row: StudentFinanceRowDto | null) => void;
}) {
  const [text, setText] = useState("");
  const [results, setResults] = useState<StudentFinanceRowDto[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    const query = text.trim();
    if (!query || target) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchStudents(query)
        .then((rows) => {
          if (!cancelled) setResults(rows.filter((row) => row.studentId !== excludeStudentId));
        })
        .catch((cause: unknown) => {
          if (!cancelled) setError(creditErrorMessage(cause));
        });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [text, target, excludeStudentId]);

  if (target) {
    return (
      <p className="rounded-lg border p-3 text-sm">
        Money was meant for <strong>{target.name}</strong> ({target.admissionNumber}
        {target.className ? ` · ${target.className}` : ""}).{" "}
        <button
          type="button"
          className="underline"
          onClick={() => { onSelect(null); setText(""); setResults([]); }}
        >
          Change
        </button>
      </p>
    );
  }
  return (
    <div className="grid gap-2">
      <label className="grid gap-1 text-sm font-medium">
        Student the money was meant for
        <Input
          type="search"
          placeholder="Search by name or admission number"
          value={text}
          maxLength={80}
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {results.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {results.map((row) => (
            <li key={row.studentId}>
              <button
                type="button"
                className="flex min-h-11 w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(row)}
              >
                <span className="min-w-0 break-words">
                  <strong>{row.name}</strong>{" "}
                  <span className="text-muted-foreground">
                    {row.admissionNumber}{row.className ? ` · ${row.className}` : ""}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
