import { useState } from "react";
import { shareGuardianInvoice, shareGuardianInvoicesZip } from "../lib/payments/guardian-invoice";
import { Button, Notice } from "./ui";

// One invoice as a PDF (`invoiceId`), or every issued invoice of the child as a
// zip (no `invoiceId`). Both go through the system share sheet.
export function GuardianInvoiceDownload({ studentId, invoiceId }: { studentId: string; invoiceId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (invoiceId) await shareGuardianInvoice(studentId, invoiceId);
      else await shareGuardianInvoicesZip(studentId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open the invoice.");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button title={invoiceId ? "Download or share invoice PDF" : "Download all invoices (zip)"} variant="secondary" loading={busy} disabled={busy} onPress={() => void download()} />
    {error ? <Notice tone="danger">{error}</Notice> : null}
  </>;
}
