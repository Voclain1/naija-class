import type { InvoiceDto } from "@school-kit/types";
import { Badge } from "@/components/ui/badge";
import { formatKobo } from "@/lib/finance/format";

/**
 * Balance hero for invoice detail (approved preview): layered emerald
 * surface, outstanding balance first, tinted summary chips, paid progress.
 */
export function InvoiceBalanceHero({ invoice }: { invoice: InvoiceDto }) {
  const outstanding = Math.max(invoice.totalDue - invoice.totalPaid, 0);
  const overpaid = Math.max(invoice.totalPaid - invoice.totalDue, 0);
  const paidPercent = invoice.totalDue > 0 ? Math.min(100, Math.round((invoice.totalPaid / invoice.totalDue) * 100)) : 100;
  const chips: Array<[string, string]> = [
    ["Total due", formatKobo(invoice.totalDue)],
    ["Paid", formatKobo(invoice.totalPaid)],
    ...(invoice.approvedAdjustmentDelta !== 0 ? [["Adjustments", formatKobo(invoice.approvedAdjustmentDelta)] as [string, string]] : []),
    ["Due date", invoice.dueDate ?? "Not set"],
  ];
  return (
    <section aria-label="Invoice balance" className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-900 via-emerald-800 to-emerald-600 p-6 text-white shadow-xl shadow-emerald-900/20">
      <div aria-hidden className="pointer-events-none absolute -right-16 -top-24 size-72 rounded-full bg-white/10" />
      <div aria-hidden className="pointer-events-none absolute -bottom-32 right-24 size-72 rounded-full bg-amber-300/20" />
      <div className="relative flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm font-medium text-emerald-100">Outstanding balance</p>
          <p data-finance-balance className="mt-1 font-mono text-4xl font-bold tabular-nums sm:text-5xl">{formatKobo(outstanding)}</p>
          <p className="mt-2 text-sm text-emerald-100">{invoice.studentName ?? "Student"}{invoice.hasApprovedAdjustment ? " - adjusted from " + formatKobo(invoice.originalTotalDue) : ""}</p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <Badge className="bg-white/15 text-white hover:bg-white/20">{invoice.status}</Badge>
          {invoice.hasApprovedAdjustment ? <Badge className="bg-amber-300/90 text-emerald-950 hover:bg-amber-300">Adjusted</Badge> : null}
          {overpaid > 0 ? <span className="text-sm text-amber-200">Overpaid by {formatKobo(overpaid)}</span> : null}
        </div>
      </div>
      <div className="relative mt-5">
        <div className="flex justify-between text-xs font-medium text-emerald-100"><span>{paidPercent}% paid</span><span>{formatKobo(invoice.totalPaid)} of {formatKobo(invoice.totalDue)}</span></div>
        <div role="progressbar" aria-valuenow={paidPercent} aria-valuemin={0} aria-valuemax={100} aria-label="Share of invoice paid" className="mt-1 h-2.5 overflow-hidden rounded-full bg-white/20">
          <div className="h-full rounded-full bg-amber-300 transition-all" style={{ width: paidPercent + "%" }} />
        </div>
      </div>
      <dl className="relative mt-5 flex flex-wrap gap-2">
        {chips.map(([label, value]) => (
          <div key={label} className="rounded-full bg-white/12 px-3 py-1.5 text-sm ring-1 ring-white/20">
            <dt className="inline text-emerald-100">{label}: </dt>
            <dd className="inline font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
