"use client";

import { useState } from "react";

// Also serves invoice downloads (a PDF or a zip): `kind` says which file the path
// must answer with, and a mismatch is treated as unavailable.
const KINDS = {
  receipt: { contentType: "application/pdf", filename: "schoolkit-receipt.pdf", label: "Download receipt PDF", gone: "This receipt is unavailable. Refresh the payment status and try again.", failed: "Could not download the receipt. Try again." },
  invoice: { contentType: "application/pdf", filename: "schoolkit-invoice.pdf", label: "Download PDF", gone: "This invoice is unavailable. Refresh the page and try again.", failed: "Could not download the invoice. Try again." },
  "invoices-zip": { contentType: "application/zip", filename: "schoolkit-invoices.zip", label: "Download all invoices (zip)", gone: "The invoices are unavailable. Refresh the page and try again.", failed: "Could not download the invoices. Try again." },
} as const;

export function ReceiptDownload({ path, publicLink = false, prominent = false, kind = "receipt" }: { path: string; publicLink?: boolean; prominent?: boolean; kind?: keyof typeof KINDS }) {
  const copy = KINDS[kind];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(path, {
        cache: "no-store", referrerPolicy: "no-referrer", redirect: "error",
        credentials: publicLink ? "omit" : "same-origin",
      });
      if (response.status === 409) throw new Error("The receipt is not ready yet. Try again later.");
      if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== copy.contentType) {
        throw new Error(copy.gone);
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = copy.filename;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error && err.name !== "TypeError" ? err.message : copy.failed);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className={prominent ? "min-h-11 w-full rounded-lg bg-[#0E5C43] px-4 py-2 text-sm font-semibold text-white hover:bg-[#094A35] focus-visible:ring-2 focus-visible:ring-[#0E5C43] disabled:opacity-50" : "font-semibold text-primary underline"} disabled={busy} onClick={() => void download()}>
      {busy ? "Downloading…" : copy.label}
    </button>
    {error && <span role="alert" className="block text-sm text-destructive">{error}</span>}
  </>;
}
