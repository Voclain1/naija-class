"use client";

import { useCallback, useEffect, useState } from "react";
import type { InvoiceAdjustmentDto, InvoiceDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { formatKobo } from "@/lib/finance/format";
import { financeErrorMessage } from "@/lib/finance/error-copy";
import { hasPermission } from "@/lib/finance/invoice-cancel";
import { DirectDiscountForm } from "@/components/finance/direct-discount-form";
import { useAuth } from "@/lib/auth/use-auth";
import {
  approveInvoiceAdjustment,
  listInvoiceAdjustments,
  proposeInvoiceAdjustment,
  rejectInvoiceAdjustment,
  reverseInvoiceAdjustment,
} from "@/lib/finance/invoices-api";

const ADJUSTABLE = new Set(["ISSUED", "PARTIALLY_PAID", "OVERDUE", "PAID"]);
const STATUS_LABEL: Record<string, string> = {
  PENDING_APPROVAL: "Pending approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  REVERSED: "Reversed",
};

function when(value: string | Date | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short" });
}

export function InvoiceAdjustmentsPanel({ invoice, permissions, onChanged }: {
  invoice: InvoiceDto;
  permissions: string[];
  onChanged: () => void | Promise<void>;
}) {
  const [rows, setRows] = useState<InvoiceAdjustmentDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [direction, setDirection] = useState<"decrease" | "increase">("decrease");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [reverseReason, setReverseReason] = useState("");
  const [reversePassword, setReversePassword] = useState("");
  const { roles } = useAuth();
  const isOwnerAdmin = roles.some((r) => r.key === "owner" || r.key === "admin");

  const load = useCallback(async () => {
    try {
      setRows(await listInvoiceAdjustments(invoice.id));
    } catch (e) {
      setError(financeErrorMessage(e));
    }
  }, [invoice.id]);

  useEffect(() => { void load(); }, [load]);

  async function act(fn: () => Promise<unknown>, success: string) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNotice(success);
      await load();
      await onChanged();
    } catch (e) {
      setError(financeErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const pending = rows.find((r) => r.status === "PENDING_APPROVAL");
  const canPropose = hasPermission(permissions, "invoice.adjust") && ADJUSTABLE.has(invoice.status) && !pending;
  const amountKobo = Math.round(Number(amount) * 100);
  const deltaKobo = direction === "decrease" ? -amountKobo : amountKobo;

  return (
    <section aria-label="Invoice adjustments" className="space-y-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">Invoice adjustments</h2>
        {invoice.hasApprovedAdjustment ? <Badge variant="secondary">Adjusted</Badge> : null}
        {pending ? <Badge variant="outline">Adjustment pending approval</Badge> : null}
      </div>
      <p className="text-sm text-muted-foreground">
        The original invoice is preserved. Original amount due {formatKobo(invoice.originalTotalDue)};
        approved adjustments {invoice.approvedAdjustmentDelta >= 0 ? "+" : "-"}{formatKobo(Math.abs(invoice.approvedAdjustmentDelta))};
        current amount due {formatKobo(invoice.totalDue)}.
      </p>
      {error ? <InlineAlert tone="destructive">{error}</InlineAlert> : null}
      {notice ? <p role="status" className="text-sm font-medium text-emerald-700">{notice}</p> : null}
      {pending && !pending.canDecide ? (
        <p className="text-sm text-muted-foreground">An adjustment is awaiting approval. Another person with approval permission must approve or reject it; the maker cannot decide their own adjustment.</p>
      ) : null}
      {canPropose ? (
        <form className="grid gap-3 sm:grid-cols-4" onSubmit={(e) => { e.preventDefault(); void act(async () => {
          await proposeInvoiceAdjustment(invoice.id, { deltaKobo, reason: reason.trim() });
          setAmount(""); setReason("");
        }, "Adjustment proposed. Another person must approve it before it takes effect."); }}>
          <label className="text-sm">Direction
            <select aria-label="Adjustment direction" className="mt-1 w-full rounded-md border bg-background px-2 py-2" value={direction} onChange={(e) => setDirection(e.target.value as "decrease" | "increase")}>
              <option value="decrease">Decrease amount due</option>
              <option value="increase">Increase amount due</option>
            </select>
          </label>
          <label className="text-sm">Adjustment amount (₦)
            <input aria-label="Adjustment amount" type="number" min="0.01" step="0.01" required className="mt-1 w-full rounded-md border bg-background px-2 py-2" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <label className="text-sm sm:col-span-2">Adjustment reason
            <input aria-label="Adjustment reason" required minLength={3} maxLength={500} className="mt-1 w-full rounded-md border bg-background px-2 py-2" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Sibling discount approved by management" />
          </label>
          <div className="sm:col-span-4">
            <Button type="submit" disabled={busy || !(amountKobo > 0) || reason.trim().length < 3}>Propose adjustment</Button>
          </div>
        </form>
      ) : null}
      {canPropose && isOwnerAdmin ? <DirectDiscountForm invoiceId={invoice.id} currentDueKobo={invoice.totalDue} onChanged={() => void act(async () => undefined, "Discount applied. The amount due has been reduced.")} /> : null}
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No adjustments yet. Propose one above; a second person must approve it before the amount due changes.</p>
      ) : (
        <ul className="space-y-3">
          {rows.map((row) => (
            <li key={row.id} className="rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={row.status === "APPROVED" ? "secondary" : "outline"}>{STATUS_LABEL[row.status] ?? row.status}</Badge>{row.appliedDirectly ? <Badge variant="secondary">Direct discount</Badge> : null}
                <span className="font-medium">{row.deltaKobo >= 0 ? "+" : "-"}{formatKobo(Math.abs(row.deltaKobo))}</span>
                <span>{row.reason}</span>
              </div>
              <p className="mt-1 text-muted-foreground">
                {formatKobo(row.originalTotalDueKobo)} → {formatKobo(row.resultingTotalDueKobo)} · proposed {when(row.createdAt)}
                {row.decidedAt ? ` · decided ${when(row.decidedAt)}` : ""}
                {row.decisionNote ? ` · ${row.decisionNote}` : ""}
                {row.reversedAt ? ` · reversed ${when(row.reversedAt)}: ${row.reversalReason ?? ""}` : ""}
              </p>
              {row.canDecide ? (
                <div className="mt-2 flex gap-2">
                  <Button size="sm" disabled={busy} onClick={() => void act(() => approveInvoiceAdjustment(invoice.id, row.id), "Adjustment approved and applied to the amount due.")}>Approve adjustment</Button>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(() => rejectInvoiceAdjustment(invoice.id, row.id), "Adjustment rejected. The invoice is unchanged.")}>Reject adjustment</Button>
                </div>
              ) : null}
              {row.canReverse ? (
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <label className="text-sm">Reversal reason
                  {row.isMaker ? <input aria-label="Your password to reverse" type="password" autoComplete="current-password" className="rounded-md border bg-background px-2 py-1 text-sm" value={reversePassword} onChange={(e) => setReversePassword(e.target.value)} placeholder="Your password" /> : null}
                    <input aria-label="Reversal reason" className="mt-1 block rounded-md border bg-background px-2 py-2" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} placeholder="Why is this being reversed?" />
                  </label>
                  <Button size="sm" variant="outline" disabled={busy || reverseReason.trim().length < 3} onClick={() => void act(async () => { await reverseInvoiceAdjustment(invoice.id, row.id, reverseReason.trim(), row.isMaker ? reversePassword : undefined); setReverseReason(""); }, "Adjustment reversed. The original amount due is restored.")}>Reverse adjustment</Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
