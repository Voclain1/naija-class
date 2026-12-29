"use client";

// Finance → Transactions: every collection movement in one place —
// payments, wallet top-ups, bank-transfer claims, refunds and unmatched
// inbound credits awaiting reconciliation. Owner/admin/bursar only
// (server re-checks payment.read + finance visibility).
import { Suspense, useCallback, useEffect, useState } from "react";

import type { CollectionTransactionsDto } from "@school-kit/types";

import { TransactionDetailSlideover } from "@/components/finance/transaction-detail-slideover";
import { useSlideoverParam } from "@/components/shared/detail-slideover";
import { apiFetch, apiFetchResponse } from "@/lib/api-client";
import { parseTxnParam, txnParam, type TransactionSelection } from "@/lib/finance/transaction-detail";

const naira = (kobo: number) =>
  `${kobo < 0 ? "−" : ""}₦${(Math.abs(kobo) / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;

function CollectionTransactionsInner() {
  const [data, setData] = useState<CollectionTransactionsDto | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("ALL");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  // ?txn=TYPE:id deep link. Opening pushes so Back closes the panel;
  // Prev/Next and related jumps replace so one Back still closes.
  const slideover = useSlideoverParam("txn");
  const selection = parseTxnParam(slideover.selectedId);
  const select = useCallback(
    (next: TransactionSelection) => slideover.open(txnParam(next)),
    [slideover],
  );
  const step = useCallback(
    (next: TransactionSelection) => slideover.step(txnParam(next)),
    [slideover],
  );
  const query = `${from ? `from=${from}` : ""}${from && to ? "&" : ""}${to ? `to=${to}` : ""}`;
  const load = useCallback(() => {
    apiFetch<CollectionTransactionsDto>(`/collection/transactions${query ? `?${query}` : ""}`)
      .then(setData)
      .catch(() => setError("Could not load transactions. Check the dates and try again."));
  }, [query]);
  useEffect(load, [load]);

  async function downloadCsv() {
    const res = await apiFetchResponse(`/collection/transactions/export.csv${query ? `?${query}` : ""}`);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a");
    a.href = url; a.download = `collection-transactions${from ? `_${from}` : ""}${to ? `_${to}` : ""}.csv`; a.click();
    URL.revokeObjectURL(url);
  }

  if (error) return <p role="alert" className="p-4 text-sm text-destructive">{error}</p>;
  if (!data) return <p className="p-4 text-sm text-muted-foreground">Loading transactions…</p>;
  const rows = filter === "ALL" ? data.rows : data.rows.filter((r) => r.type === filter || r.status === filter);

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Transactions &amp; wallet top-ups</h1>
          <p className="text-sm text-muted-foreground">Collection money for the chosen dates (Africa/Lagos), reconciled in one place. Pending and unmatched counts cover all time so nothing is lost.</p>
        </div>
        <button type="button" onClick={() => void downloadCsv()}
          className="min-h-11 rounded-md border border-input bg-background px-4 py-2 text-sm font-medium">
          Export CSV
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
        {[
          ["Collected", naira(data.summary.collectedKobo)],
          ["Wallet top-ups", naira(data.summary.walletTopUpsKobo)],
          ["Pending claims", String(data.summary.pendingClaims)],
          ["Unmatched credits", String(data.summary.unmatchedCredits)],
          ["Refunds", naira(data.summary.refundsKobo)],
        ].map(([label, value]) => (
          <div key={label} className="min-w-0 rounded-lg border border-border bg-card p-3">
            <p className="text-xs text-muted-foreground">{label}</p>
            <p className="truncate text-lg font-bold tabular-nums">{value}</p>
          </div>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">
        Reconciliation: matched {naira(data.reconciliation.matchedKobo)} · unmatched {naira(data.reconciliation.unmatchedKobo)}
        {data.summary.unmatchedCredits > 0 ? " — resolve unmatched credits so no parent payment is lost." : ""}
      </p>

      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-sm font-medium">From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="min-h-11 rounded-md border border-input bg-background px-3 py-2" /></label>
        <label className="flex flex-col gap-1 text-sm font-medium">To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="min-h-11 rounded-md border border-input bg-background px-3 py-2" /></label>
        {(from || to) && <button type="button" onClick={() => { setFrom(""); setTo(""); }} className="min-h-11 rounded-md border border-input px-4 py-2 text-sm">All dates</button>}
      </div>
      {data.hasMore && <p className="text-sm text-muted-foreground">Showing the latest {data.rows.length} rows in this window — totals cover the whole window. Narrow the dates or export CSV for every row.</p>}
      <label className="flex max-w-xs flex-col gap-1 text-sm font-medium">
        Show
        <select value={filter} onChange={(e) => setFilter(e.target.value)}
          className="min-h-11 rounded-md border border-input bg-background px-3 py-2">
          <option value="ALL">Everything</option>
          <option value="WALLET_TOPUP">Wallet top-ups</option>
          <option value="PAYMENT">Invoice payments</option>
          <option value="BANK_CLAIM">Bank-transfer claims</option>
          <option value="REFUND">Refunds</option>
          <option value="UNMATCHED">Unmatched credits</option>
        </select>
      </label>

      <div className="overflow-x-auto rounded-lg border border-border">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="bg-muted/50"><tr>
            {["When", "Type", "Student", "Amount", "Status", "Reference / receipt", "Detail"].map((h) =>
              <th key={h} className="px-3 py-2 font-semibold">{h}</th>)}
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.type}:${r.id}`} onClick={() => select({ type: r.type, id: r.id })} className={`cursor-pointer border-t border-border hover:bg-muted/50 ${selection?.type === r.type && selection?.id === r.id ? "bg-muted" : ""}`}>
                <td className="whitespace-nowrap px-3 py-2">{new Date(r.occurredAt).toLocaleDateString("en-NG")}</td>
                <td className="px-3 py-2">{r.type.replace(/_/g, " ")}</td>
                <td className="px-3 py-2">{r.studentName ?? "—"}{r.admissionNumber ? ` (${r.admissionNumber})` : ""}</td>
                <td className="whitespace-nowrap px-3 py-2 font-semibold tabular-nums">{naira(r.amountKobo)}</td>
                <td className="px-3 py-2">{r.status}</td>
                <td className="break-all px-3 py-2 font-mono text-xs">{r.reference ?? r.receiptNumber ?? "—"}</td><td className="px-3 py-2"><button type="button" className="text-sm font-medium underline-offset-4 hover:underline" aria-label={`View ${r.type.replace(/_/g, " ").toLowerCase()} detail`} onClick={(e) => { e.stopPropagation(); select({ type: r.type, id: r.id }); }}>View</button></td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">No transactions yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <TransactionDetailSlideover selection={selection} rows={rows.map((r) => ({ type: r.type, id: r.id }))} onClose={slideover.close} onSelect={step} onResolved={load} />
    </div>
  );
}

export default function CollectionTransactionsPage() {
  return <Suspense fallback={null}><CollectionTransactionsInner /></Suspense>;
}
