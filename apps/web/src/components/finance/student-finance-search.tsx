"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatKobo, type StudentFinanceInvoiceDto, type StudentFinanceSearchResultDto } from "@school-kit/types";
import { apiFetch } from "@/lib/api-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PendingTransfers } from "./pending-transfers";

function InvoiceRows({ title, invoices }: { title: string; invoices: StudentFinanceInvoiceDto[] }) {
  if (!invoices.length) return null;
  return <section className="grid gap-2">
    <h4 className="text-sm font-semibold">{title}</h4>
    <ul className="divide-y rounded-lg border">
      {invoices.map((invoice) => <li key={invoice.invoiceId} className="grid gap-2 px-3 py-2 text-sm">
        <div className="flex flex-wrap justify-between gap-2">
          <Link className="font-medium text-primary underline" href={`/finance/invoices/${invoice.invoiceId}`}>
            {invoice.termName} · {invoice.academicYearLabel}{invoice.supplementary ? " · Supplementary" : ""}
          </Link>
          <span>{invoice.status.toLowerCase().replaceAll("_", " ")} · {formatKobo(invoice.balanceKobo)} outstanding</span>
        </div>
        <PendingTransfers count={invoice.pendingBankTransferClaims} invoiceId={invoice.invoiceId} />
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
      <h2 className="text-lg font-semibold">Find a student’s invoices</h2>
      <p className="text-sm text-muted-foreground">View current-term invoices and outstanding balances from earlier terms.</p>
    </div>
    <label className="grid max-w-md gap-2 text-sm font-medium">Student name or admission number
      <Input type="search" value={text} maxLength={80} onChange={(event) => {
        setText(event.target.value); setPage(1); setResult(undefined); setError(""); setLoading(false);
      }} />
    </label>
    {loading && <p role="status" className="text-sm">Searching students…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={() => setRetry((n) => n + 1)}>Retry</button></p>}
    {result?.data.length === 0 && <p className="text-sm text-muted-foreground">No students match your search.</p>}
    {result && !error && result.data.map((student) => <article key={student.studentId} className="grid gap-3 rounded-xl border p-3">
      <header className="flex flex-wrap justify-between gap-2">
        <div><h3 className="font-semibold">{student.name}</h3><p className="text-sm text-muted-foreground">{student.admissionNumber}{student.className && ` · ${student.className}`}</p></div>
        <p className="text-sm font-medium">{student.hasOpenInvoices ? `${formatKobo(student.outstandingKobo)} outstanding` : "No open invoice"}</p>
      </header>
      {student.currentTermState === "NO_CURRENT_TERM" && <p className="text-sm">No current term is set.</p>}
      {student.currentTermState === "NO_INVOICE" && <p className="text-sm">No current-term invoice.</p>}
      <InvoiceRows title="Current term" invoices={student.currentInvoices} />
      <InvoiceRows title="Earlier outstanding invoices" invoices={student.arrears} />
    </article>)}
    {result && result.total > result.limit && <div className="flex items-center gap-3 text-sm">
      <Button variant="outline" disabled={page === 1 || loading} onClick={() => setPage(page - 1)}>Previous</Button>
      <span>Page {result.page} of {Math.ceil(result.total / result.limit)}</span>
      <Button variant="outline" disabled={page * result.limit >= result.total || loading} onClick={() => setPage(page + 1)}>Next</Button>
    </div>}
  </section>;
}
