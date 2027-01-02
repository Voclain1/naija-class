"use client";

// Wave 11 (parent only): one invoice as a read-only bottom sheet —
// items, totals, balance, due date and receipts — from the invoice list
// the guardian's child page already loaded through the guardian-gated
// read. No new fetch and no widening: this component is only ever
// rendered on the parent child page, never on the student surface
// (students have no fees surface at all).
//
// Paying stays exactly where it was, on the invoice card on the page:
// no checkout, method choice or bank details live in the sheet, so a
// sheet can never start a payment. Receipt/invoice downloads reuse the
// existing ReceiptDownload paths the card already offers.

import { invoiceStatusLabel, type PortalInvoiceDto } from "@school-kit/types";

import { BottomSheet } from "@/components/bottom-sheet";
import { ReceiptDownload } from "@/components/finance/receipt-download";
import { adjacentId, positionLabel } from "@/lib/bottom-sheet";
import { dueDateLabel, formatNaira, lagosTodayIso } from "@/lib/parent-home";

function Row({
  label,
  value,
  strong = false,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  strong?: boolean;
}) {
  return (
    <div
      className={`flex items-start justify-between gap-3 ${strong ? "font-semibold" : ""}`}
    >
      <span className="min-w-0 break-words">{label}</span>
      <span className="shrink-0 tabular-nums">{value}</span>
    </div>
  );
}

export function InvoiceBottomSheet({
  invoice,
  childFirstName,
  ids,
  onClose,
  onStep,
}: {
  invoice: PortalInvoiceDto;
  childFirstName: string;
  ids: readonly string[];
  onClose: () => void;
  onStep: (id: string) => void;
}) {
  const balance = invoice.totalDue - invoice.totalPaid;
  const prev = adjacentId(ids, invoice.id, -1);
  const next = adjacentId(ids, invoice.id, 1);
  const due = dueDateLabel(invoice.dueDate, lagosTodayIso(), balance > 0);

  return (
    <BottomSheet
      label="Invoice summary"
      eyebrow={`${childFirstName}'s fees`}
      title={invoice.term.name}
      subtitle={
        invoice.supplementary ? "Supplementary invoice" : due ?? undefined
      }
      status={
        <span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-semibold text-primary">
          {invoiceStatusLabel[invoice.status]}
        </span>
      }
      position={positionLabel(ids, invoice.id)}
      onPrev={prev ? () => onStep(prev) : null}
      onNext={next ? () => onStep(next) : null}
      prevLabel="Previous invoice"
      nextLabel="Next invoice"
      onClose={onClose}
      footer={
        <p className="text-center text-sm text-muted-foreground">
          To pay, close this summary and use the payment options on the
          invoice below.
        </p>
      }
    >
      <div className="space-y-5 text-sm">
        {invoice.supplementary && due ? (
          <p className="text-muted-foreground">{due}</p>
        ) : null}

        <section aria-label="Invoice items" className="space-y-2">
          <h3 className="font-semibold">Items</h3>
          {invoice.items.length === 0 ? (
            <p className="text-muted-foreground">No items on this invoice.</p>
          ) : (
            <ul className="space-y-2">
              {invoice.items.map((item, idx) => (
                <li
                  key={(item.feeItemId ?? item.chargeId ?? "") + idx}
                  className="space-y-1"
                >
                  <Row
                    label={`${item.categoryName} — ${item.feeName}`}
                    value={formatNaira(item.amount)}
                  />
                  {item.discountsApplied.map((discount) => (
                    <div key={discount.ruleId} className="pl-4 text-emerald-700 dark:text-emerald-300">
                      <Row
                        label={discount.ruleName}
                        value={`-${formatNaira(discount.discountAmount)}`}
                      />
                    </div>
                  ))}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Invoice totals" className="space-y-1.5 border-t pt-4">
          <Row label="Total due" value={formatNaira(invoice.totalDue)} />
          <Row label="Paid" value={formatNaira(invoice.totalPaid)} />
          <Row
            label={balance > 0 ? "Balance outstanding" : "Balance"}
            value={formatNaira(Math.max(0, balance))}
            strong
          />
          {(invoice.pendingBankTransferClaims ?? 0) > 0 ? (
            <p className="text-muted-foreground">
              {invoice.pendingBankTransferClaims} bank transfer
              {invoice.pendingBankTransferClaims === 1 ? "" : "s"} waiting
              for the school to check.
            </p>
          ) : null}
          {invoice.status !== "DRAFT" ? (
            <p className="pt-1">
              <ReceiptDownload
                kind="invoice"
                path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/invoices/${encodeURIComponent(invoice.id)}/invoice.pdf`}
              />
            </p>
          ) : null}
        </section>

        {invoice.receipts && invoice.receipts.length > 0 ? (
          <section aria-label="Receipts" className="space-y-2 border-t pt-4">
            <h3 className="font-semibold">Receipts</h3>
            <ul className="space-y-2">
              {invoice.receipts.map((receipt) => (
                <li
                  key={receipt.paymentId}
                  className="rounded-xl bg-muted/40 p-3"
                >
                  <p className="break-words">
                    {receipt.method.replaceAll("_", " ")} · Received{" "}
                    {formatNaira(receipt.amountKobo)} · Applied{" "}
                    {formatNaira(receipt.appliedKobo)}
                    {receipt.unappliedKobo > 0
                      ? ` · Held for school review ${formatNaira(receipt.unappliedKobo)}`
                      : ""}
                    {receipt.receiptAvailable && receipt.receiptNumber
                      ? ` · ${receipt.receiptNumber}`
                      : ""}
                  </p>
                  {receipt.receiptAvailable ? (
                    <p className="mt-1">
                      <ReceiptDownload
                        path={`/api/portal/students/${encodeURIComponent(invoice.studentId)}/payments/${encodeURIComponent(receipt.paymentId)}/receipt.pdf`}
                      />
                    </p>
                  ) : (
                    <p className="mt-1 text-muted-foreground">
                      {receipt.receiptStatus === "PENDING"
                        ? "Receipt being prepared"
                        : receipt.receiptStatus === "FAILED"
                          ? "Receipt delayed. Contact the school if it remains unavailable."
                          : receipt.receiptStatus === "UNAPPLIED"
                            ? "Funds awaiting reconciliation"
                            : receipt.receiptStatus === "VOID"
                              ? "Payment reversed"
                              : "Receipt unavailable"}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </BottomSheet>
  );
}
