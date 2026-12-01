"use client";

import { useState } from "react";

export function ReceiptDownload({ path, publicLink = false, prominent = false }: { path: string; publicLink?: boolean; prominent?: boolean }) {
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
    <button type="button" className={prominent ? "min-h-11 w-full rounded-lg bg-[#0E5C43] px-4 py-2 text-sm font-semibold text-white hover:bg-[#094A35] focus-visible:ring-2 focus-visible:ring-[#0E5C43] disabled:opacity-50" : "font-semibold text-primary underline"} disabled={busy} onClick={() => void download()}>
      {busy ? "Downloading…" : "Download receipt PDF"}
    </button>
    {error && <span role="alert" className="block text-sm text-destructive">{error}</span>}
  </>;
}
