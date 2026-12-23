"use client";

// Parent credit card (docs/modules/student-credit.md §6): renders only
// from the guardian invoice payload's creditBalanceKobo/creditEntries,
// which the API sends only when the child has credit entries — so with
// the feature off and no credit, nothing renders. Guardians only; the
// student portal payload never carries credit. Balances are the API's
// figures, never computed here.

import type { PortalInvoiceDto, PortalStudentCreditEntryDto } from "@school-kit/types";

const KIND_LABELS: Record<string, string> = {
  GRANT: "Overpayment held in wallet",
  APPLY: "Applied to an invoice",
  REVERSE_GRANT: "Credit grant reversed",
  REVERSE_APPLY: "Application reversed",
  REFUND_OUT: "Refunded to you",
  WRONG_ACCOUNT_OUT: "Moved to another student (wrong account)",
  WRONG_ACCOUNT_IN: "Received from another student (wrong account)",
  MANUAL_GRANT: "Wallet money added by the school",
  MANUAL_ADJUST: "Balance adjustment by the school",
};

function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`;
}

function formatDate(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
}

export function StudentCreditCard({
  firstName,
  creditBalanceKobo,
  creditEntries,
  invoices,
}: {
  firstName: string;
  creditBalanceKobo?: number;
  creditEntries?: PortalStudentCreditEntryDto[];
  invoices: PortalInvoiceDto[];
}) {
  if (creditBalanceKobo === undefined || !creditEntries?.length) return null;
  const invoiceLabel = (invoiceId: string | null): string | null => {
    if (!invoiceId) return null;
    const invoice = invoices.find((row) => row.id === invoiceId);
    return invoice ? `${invoice.term.name} invoice` : null;
  };
  return (
    <section
      aria-label={`Student wallet for ${firstName}`}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-emerald-300 bg-emerald-50 p-4 shadow-sm dark:border-emerald-800 dark:bg-emerald-950"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">
          Student wallet for {firstName}
        </h3>
        <p className="text-xl font-bold tabular-nums">{formatNaira(creditBalanceKobo)}</p>
      </div>
      <p className="text-sm text-muted-foreground">
        {creditBalanceKobo > 0
          ? "This money is held in your child's wallet with the school. It can be applied to a later invoice or refunded — contact the bursary if you would like either."
          : "No money is currently held in this wallet. The history below shows how earlier wallet money was used."}
      </p>
      <ul className="divide-y divide-emerald-200/70 dark:divide-emerald-900">
        {creditEntries.map((entry) => {
          const target = entry.kind === "APPLY" ? invoiceLabel(entry.targetInvoiceId) : null;
          return (
            <li key={entry.id} className="grid gap-0.5 py-2 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="min-w-0 break-words font-medium">
                  {target ? `Applied to ${target}` : (KIND_LABELS[entry.kind] ?? "Credit entry")}
                </span>
                <span className="tabular-nums font-semibold">
                  {entry.amountKobo < 0
                    ? `−${formatNaira(-entry.amountKobo)}`
                    : `+${formatNaira(entry.amountKobo)}`}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{formatDate(entry.createdAt)}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
