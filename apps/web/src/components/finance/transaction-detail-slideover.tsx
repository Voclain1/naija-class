"use client";

// Finance transaction detail slideover: one panel for every collection
// kind (wallet top-up, invoice payment, bank-transfer claim, refund,
// inbound credit). Deep-linked via ?txn=TYPE:id, prev/next steps through
// the visible rows, and an unmatched inbound credit can be resolved to a
// student here (the server re-checks payment.record and grants the wallet).
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { formatKobo, type CollectionTransactionDetailDto, type StudentFinanceRowDto, type StudentFinanceSearchResultDto } from "@school-kit/types";

import { ReceiptActions } from "@/components/finance/receipt-actions";
import { DetailSlideover } from "@/components/shared/detail-slideover";
import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api-client";
import { financeErrorMessage } from "@/lib/finance/error-copy";
import { adjacentSelection, type TransactionSelection } from "@/lib/finance/transaction-detail";

const TYPE_LABEL: Record<string, string> = {
  WALLET_TOPUP: "Wallet top-up", PAYMENT: "Invoice payment", BANK_CLAIM: "Bank-transfer claim",
  REFUND: "Refund", INBOUND_CREDIT: "Bank credit",
};

function pretty(value: string) { return value.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()); }
function when(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function TransactionDetailSlideover({ selection, rows, onClose, onSelect, onResolved }: {
  selection: TransactionSelection | null;
  rows: TransactionSelection[];
  onClose: () => void;
  onSelect: (selection: TransactionSelection) => void;
  onResolved: () => void;
}) {
  const [detail, setDetail] = useState<CollectionTransactionDetailDto | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  // Stale-response guard: prev/next (or a related link) can change the
  // selection while a detail fetch is in flight. Only the latest request
  // may write state, so a slow earlier response never paints the wrong
  // transaction — or its resolve form — under the new selection.
  const loadSeq = useRef(0);
  const prev = selection ? adjacentSelection(rows, selection, -1) : null;
  const next = selection ? adjacentSelection(rows, selection, 1) : null;
  const load = useCallback(async () => {
    if (!selection) return;
    const seq = ++loadSeq.current;
    setError("");
    try {
      const fetched = await apiFetch<CollectionTransactionDetailDto>(`/collection/transactions/${selection.type}/${selection.id}`);
      if (loadSeq.current !== seq) return;
      setDetail(fetched);
    } catch (e) {
      if (loadSeq.current !== seq) return;
      setDetail(null); setError(financeErrorMessage(e));
    }
  }, [selection]);
  useEffect(() => { setDetail(null); setNotice(""); void load(); }, [load]);
  if (!selection) return null;
  const current = detail && detail.id === selection.id && detail.type === selection.type ? detail : null;
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(window.location.href); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setError("Could not copy the link."); }
  };
  const positionIndex = rows.findIndex((r) => r.type === selection.type && r.id === selection.id);
  return (
    <DetailSlideover
      label="Transaction detail"
      eyebrow={TYPE_LABEL[selection.type] ?? pretty(selection.type)}
      title={current ? formatKobo(current.amountKobo) : "Loading…"}
      subtitle={current ? `${pretty(current.status)} · ${when(current.occurredAt)}` : undefined}
      position={positionIndex >= 0 ? `${positionIndex + 1} of ${rows.length}` : null}
      onPrev={prev ? () => onSelect(prev) : null}
      onNext={next ? () => onSelect(next) : null}
      prevLabel="Previous transaction"
      nextLabel="Next transaction"
      onClose={onClose}
      headerActions={
        <Button type="button" variant="ghost" size="icon" aria-label="Copy link to this transaction" onClick={copyLink}>{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}</Button>
      }
    >
          {error && <InlineAlert tone="destructive">{error}</InlineAlert>}
          {!current && !error && <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading transaction…</p>}
          {current && (
            <div className="space-y-6">
              <dl className="space-y-3 text-sm">
                {current.student && <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Student</dt><dd className="text-right"><Link className="font-medium underline-offset-4 hover:underline" href={`/students/${current.student.id}`}>{current.student.name}</Link>{current.student.admissionNumber && <span className="block text-muted-foreground">{current.student.admissionNumber}</span>}</dd></div>}
                {current.invoice && <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Invoice</dt><dd className="text-right"><Link className="font-medium underline-offset-4 hover:underline" href={`/finance/invoices/${current.invoice.id}`}>{pretty(current.invoice.status)} · balance {formatKobo(current.invoice.balanceKobo)}</Link><span className="block text-muted-foreground">{formatKobo(current.invoice.totalPaidKobo)} of {formatKobo(current.invoice.totalDueKobo)} paid</span></dd></div>}
                {current.reference && <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Reference</dt><dd className="break-all text-right font-mono text-xs">{current.reference}</dd></div>}
                {current.receiptNumber && <div className="flex justify-between gap-4"><dt className="text-muted-foreground">Receipt</dt><dd className="font-mono text-xs">{current.receiptNumber}</dd></div>}
                {current.details.map((f) => <div key={f.label} className="flex justify-between gap-4"><dt className="text-muted-foreground">{f.label}</dt><dd className="max-w-[60%] text-right">{/at$/.test(f.label) ? when(f.value) : f.value}</dd></div>)}
              </dl>
              {current.paymentId && current.student && <ReceiptActions paymentId={current.paymentId} receiptNumber={current.receiptNumber} studentName={current.student.name} amountLabel={formatKobo(current.amountKobo)} />}
              {current.related.length > 0 && <div><h3 className="text-sm font-medium">Related</h3><div className="mt-2 flex flex-wrap gap-2">{current.related.map((r) => <Button key={`${r.type}:${r.id}`} type="button" variant="outline" size="sm" onClick={() => onSelect({ type: r.type, id: r.id })}>{r.label}</Button>)}</div></div>}
              {notice ? <p role="status" className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p> : null}
            {current.canResolve && <ResolveInbound key={current.id} creditId={current.id} amountLabel={formatKobo(current.amountKobo)} onResolved={async () => { setNotice("Matched and granted to the student wallet."); await load(); onResolved(); }} />}
            </div>
          )}
    </DetailSlideover>
  );
}

function ResolveInbound({ creditId, amountLabel, onResolved }: { creditId: string; amountLabel: string; onResolved: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<StudentFinanceRowDto[]>([]);
  const [picked, setPicked] = useState<StudentFinanceRowDto | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (query.trim().length < 2 || picked) { setResults([]); return; }
    const timer = setTimeout(() => {
      apiFetch<StudentFinanceSearchResultDto>(`/finance/student-balances?q=${encodeURIComponent(query.trim())}&page=1&limit=8`)
        .then((data) => setResults(data.data)).catch((e) => setError(financeErrorMessage(e)));
    }, 300);
    return () => clearTimeout(timer);
  }, [query, picked]);
  const resolve = async () => {
    if (!picked) return;
    setBusy(true); setError("");
    try {
      await apiFetch(`/collection/inbound-credits/${creditId}/resolve`, { method: "POST", body: { studentId: picked.studentId, reason: reason.trim() || "Matched from transaction detail" } });
      setDone(true); await onResolved();
    } catch (e) { setError(financeErrorMessage(e)); } finally { setBusy(false); }
  };
  if (done) return <p className="rounded-md border p-3 text-sm">Done.</p>;
  return (
    <section aria-label="Resolve bank credit" className="rounded-lg border p-4">
      <h3 className="text-sm font-medium">Match this {amountLabel} credit</h3>
      <p className="mt-1 text-sm text-muted-foreground">Pick the student and the amount is granted to their wallet. This cannot be undone here.</p>
      {error && <div className="mt-3"><InlineAlert tone="destructive">{error}</InlineAlert></div>}
      <label className="mt-3 block text-sm font-medium" htmlFor="resolve-student-search">Student</label>
      <input id="resolve-student-search" className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder="Search name or admission number" value={picked ? picked.name : query} onChange={(e) => { setPicked(null); setQuery(e.target.value); }} />
      {results.length > 0 && <ul className="mt-2 divide-y rounded-md border">{results.map((r) => <li key={r.studentId}><button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted" onClick={() => { setPicked(r); setResults([]); }}>{r.name}{r.admissionNumber ? ` · ${r.admissionNumber}` : ""}</button></li>)}</ul>}
      <label className="mt-3 block text-sm font-medium" htmlFor="resolve-reason">Reason (optional)</label>
      <input id="resolve-reason" className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Parent confirmed by phone" />
      <Button type="button" className="mt-4 w-full" disabled={!picked || busy} onClick={resolve}>{busy ? "Matching…" : picked ? `Match to ${picked.name}` : "Pick a student to match"}</Button>
    </section>
  );
}
