"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { InlineAlert } from "@/components/shared/inline-alert";
import { discountInvoice } from "@/lib/finance/invoices-api";
import { formatKobo } from "@/lib/finance/format";
import { financeErrorMessage } from "@/lib/finance/error-copy";

export function DirectDiscountForm({ invoiceId, currentDueKobo, onChanged }: { invoiceId: string; currentDueKobo: number; onChanged: () => void }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const amountKobo = Math.round((Number.parseFloat(amount) || 0) * 100);
  async function apply() {
    setBusy(true); setError(null);
    try {
      await discountInvoice(invoiceId, { amountKobo, reason: reason.trim(), currentPassword: password, confirmed: true, idempotencyKey });
      setIdempotencyKey(crypto.randomUUID()); setAmount(""); setReason(""); setPassword(""); setConfirmed(false); setReviewing(false);
      onChanged();
    } catch (e) { setError(financeErrorMessage(e)); } finally { setBusy(false); }
  }
  return (
    <section aria-label="Direct discount" className="space-y-2 rounded-md border p-3">
      <h3 className="font-semibold">Discount this invoice (owner/admin)</h3>
      <p className="text-sm text-muted-foreground">Owner/admin only. No second approver needed: confirm with your password and the discount applies immediately. The original invoice is preserved and the discount can be reversed.</p>
      {error ? <InlineAlert tone="destructive" title="Discount failed">{error}</InlineAlert> : null}
      {!reviewing ? (
        <div className="flex flex-wrap gap-2">
          <input aria-label="Discount amount" type="number" min="0" step="0.01" className="w-36 rounded-md border bg-background px-2 py-2 text-sm" value={amount} onChange={(e) => { setAmount(e.target.value); setIdempotencyKey(crypto.randomUUID()); }} placeholder="Amount (NGN)" />
          <input aria-label="Discount reason" className="min-w-48 flex-1 rounded-md border bg-background px-2 py-2 text-sm" value={reason} onChange={(e) => { setReason(e.target.value); setIdempotencyKey(crypto.randomUUID()); }} placeholder="Reason for discount" />
          <Button size="sm" disabled={amountKobo <= 0 || reason.trim().length < 3} onClick={() => setReviewing(true)}>Review discount</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-sm">Are you sure? This immediately reduces the amount due by <strong>{formatKobo(amountKobo)}</strong>, from {formatKobo(currentDueKobo)} to {formatKobo(currentDueKobo - amountKobo)}. Reason: {reason.trim()}</p>
          <div className="flex flex-wrap items-center gap-2">
            <input aria-label="Confirm your password" type="password" autoComplete="current-password" className="w-56 rounded-md border bg-background px-2 py-2 text-sm" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Your password" />
            <label className="flex items-center gap-2 text-sm"><input aria-label="I understand this applies immediately" type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I understand this applies immediately</label>
            <Button size="sm" disabled={busy || !password || !confirmed} onClick={() => void apply()}>Apply discount now</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setReviewing(false)}>Back</Button>
          </div>
        </div>
      )}
    </section>
  );
}
