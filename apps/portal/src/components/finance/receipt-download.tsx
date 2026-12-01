"use client";

import { useState } from "react";

export function ReceiptDownload({ path, publicLink = false }: { path: string; publicLink?: boolean }) {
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
      if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "application/pdf") {
        throw new Error("This receipt is unavailable. Refresh the payment status and try again.");
      }
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "schoolkit-receipt.pdf";
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error && err.name !== "TypeError" ? err.message : "Could not download the receipt. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="font-semibold text-primary underline" disabled={busy} onClick={() => void download()}>
      {busy ? "Downloading…" : "Download receipt PDF"}
    </button>
    {error && <span role="alert" className="block text-sm text-destructive">{error}</span>}
  </>;
}
