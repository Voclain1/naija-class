"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { hasPermission } from "@/lib/auth/has-permission";
import { useAuth } from "@/lib/auth/use-auth";
import { formatKobo, invoiceStatusLabel, type InvoiceStatus, type StudentFinanceInvoiceDto, type StudentFinanceSearchResultDto } from "@school-kit/types";
import { apiFetch } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PendingTransfers } from "./pending-transfers";

function InvoiceRows({ title, invoices }: { title: string; invoices: StudentFinanceInvoiceDto[] }) {
  const { permissions } = useAuth();
  const canReadPayments = hasPermission(permissions, "payment.read");
  const canRecord = hasPermission(permissions, "payment.record");
  if (!invoices.length) return null;
  return <section className="grid gap-2">
    <h4 className="text-sm font-semibold">{title}</h4>
    <ul className="divide-y rounded-lg border">
      {invoices.map((invoice) => <li key={invoice.invoiceId} className="grid gap-2 px-3 py-2 text-sm">
        <div className="flex flex-wrap justify-between gap-2">
          <Link className="font-medium text-primary underline" href={`/finance/invoices/${invoice.invoiceId}`}>
            {invoice.termName} · {invoice.academicYearLabel}{invoice.supplementary ? " · Supplementary" : ""}
          </Link>
          <span data-finance-balance={invoice.status === "PAID" ? "paid" : invoice.status === "OVERDUE" ? "overdue" : invoice.balanceKobo > 0 ? "outstanding" : undefined}>
            {invoiceStatusLabel[invoice.status as InvoiceStatus] ?? invoice.status}

          </span>
        </div>
        <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-x-4 gap-y-2 tabular-nums">
          <div><dt className="text-xs text-muted-foreground">Billed</dt><dd>{formatKobo(invoice.totalDueKobo)}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Paid</dt><dd>{formatKobo(invoice.totalPaidKobo)}</dd></div>
          <div><dt className="text-xs text-muted-foreground">Outstanding</dt><dd data-finance-balance={invoice.status === "OVERDUE" ? "overdue" : invoice.balanceKobo > 0 ? "outstanding" : undefined}>{formatKobo(invoice.balanceKobo)}</dd></div>
        </dl>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          {canReadPayments && <Link href={`/finance/invoices/${invoice.invoiceId}#payment-history`} className="font-medium text-primary underline-offset-4 hover:underline">Payment history</Link>}
          {canRecord && invoice.balanceKobo > 0 && ["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(invoice.status) &&
            <Link href={`/finance/invoices/${invoice.invoiceId}#record-payment`} className="font-medium text-primary underline-offset-4 hover:underline">Record payment</Link>}
        </div>
        {canReadPayments && <PendingTransfers count={invoice.pendingBankTransferClaims} invoiceId={invoice.invoiceId} />}
      </li>)}
    </ul>
  </section>;
}

export function StudentFinanceSearch() {
  const [text, setText] = useState("");
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<StudentFinanceSearchResultDto>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const query = text.trim();
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      void apiFetch<StudentFinanceSearchResultDto>(`/finance/student-balances?${new URLSearchParams({ q: query, page: String(page), limit: "10" })}`, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResult(data); })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not search student balances.");
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [text, page, retry]);

  return <section aria-label="Student invoice search" className="grid gap-4 rounded-xl border bg-card p-4 sm:p-6">
    <div>
      <h2 className="flex items-center gap-2 text-base font-semibold sm:text-lg"><Search className="size-4 text-primary" aria-hidden />Student finance search</h2>
      <p className="text-sm text-muted-foreground">View current-term invoices and outstanding balances from earlier terms.</p>
    </div>
    <label className="grid max-w-2xl gap-2 text-sm font-medium">Student name or admission number
      <Input type="search" placeholder="Search by name or admission number" value={text} maxLength={80} onChange={(event) => {
        setText(event.target.value); setPage(1); setResult(undefined); setError(""); setLoading(false);
      }} />
    </label>
    {loading && <p role="status" className="text-sm">Searching students…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={() => setRetry((n) => n + 1)}>Retry</button></p>}
    {result?.data.length === 0 && <p className="text-sm text-muted-foreground">No students match your search.</p>}
    {result && !error && result.data.map((student) => <article key={student.studentId} className="grid gap-3 rounded-xl border p-3">
      <header className="flex flex-wrap justify-between gap-2">
        <div><h3 className="font-semibold">{student.name}</h3><p className="text-sm text-muted-foreground">{student.admissionNumber}{student.className && ` · ${student.className}`}</p></div>
        <p className="text-sm font-semibold tabular-nums" data-finance-balance={student.hasOpenInvoices ? "outstanding" : undefined}>{student.hasOpenInvoices ? `${formatKobo(student.outstandingKobo)} outstanding` : "No open invoice"}</p>
      </header>
      {student.currentTermState === "NO_CURRENT_TERM" && <p className="text-sm">No current term is set.</p>}
      {student.currentTermState === "NO_INVOICE" && <p className="text-sm">No current-term invoice.</p>}
      <InvoiceRows title="Current term" invoices={student.currentInvoices} />
      <InvoiceRows title="Earlier outstanding invoices" invoices={student.arrears} />
    </article>)}
    {result && result.total > result.limit && <div className="flex flex-wrap items-center gap-3 text-sm">
      <Button variant="outline" disabled={page === 1 || loading} onClick={() => setPage(page - 1)}>Previous</Button>
      <span>Page {result.page} of {Math.ceil(result.total / result.limit)}</span>
      <Button variant="outline" disabled={page * result.limit >= result.total || loading} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
  </section>;
}
