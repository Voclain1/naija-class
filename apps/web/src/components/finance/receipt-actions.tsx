"use client";

// View / print / share for a just-recorded payment's receipt (#634).
//
// Before this, the web offered only "Open receipt" after recording — the
// phone already had share + print (mobile ReceiptActions), so a bursar on
// a computer had to open the receipt and work out the rest alone. All three
// actions here use the same signed receipt URL the API issues; nothing is
// re-rendered or recomputed in the browser, and no amount is derived here
// (the caller passes the server's figure, already formatted for display).
//
// Print opens the receipt in its own tab and asks that tab to print. The
// receipt is served from signed storage, so the print call is best-effort:
// if the browser refuses it cross-origin, the tab is still open on the
// receipt and Ctrl/Cmd+P works there — the button never dead-ends.

import { useState } from "react";
import { Copy, Loader2, MessageCircle, Printer, Receipt, Share2 } from "lucide-react";

import { InlineAlert } from "@/components/shared/inline-alert";
import { Button } from "@/components/ui/button";
import { financeErrorMessage } from "@/lib/finance/error-copy";
import { getPaymentReceiptUrl } from "@/lib/finance/payments-api";
import { receiptShareText, receiptWhatsAppUrl } from "@/lib/finance/receipt-share";

export function ReceiptActions({
  paymentId,
  receiptNumber,
  studentName,
  amountLabel,
  size = "default",
}: {
  paymentId: string;
  receiptNumber: string | null;
  studentName?: string | null;
  /** Server amount, already formatted by the caller. Display only. */
  amountLabel?: string | null;
  size?: "default" | "sm";
}) {
  const [busy, setBusy] = useState<"view" | "print" | "share" | "copy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function receiptUrl(): Promise<string> {
    const { url } = await getPaymentReceiptUrl(paymentId);
    return url;
  }

  async function openInTab(print: boolean) {
    setBusy(print ? "print" : "view");
    setError(null);
    setNotice(null);
    // Open the tab inside the click; a window.open after an await is
    // blocked as a pop-up by most browsers.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const url = await receiptUrl();
      if (!tab) {
        window.location.href = url;
        return;
      }
      tab.location.href = url;
      if (print) {
        // Best-effort: signed storage is cross-origin, so this may be
        // refused. The receipt tab stays open either way.
        window.setTimeout(() => {
          try {
            tab.focus();
            tab.print();
          } catch {
            // The bursar can print from the open receipt tab.
          }
        }, 900);
        setNotice("The receipt opened in a new tab. If printing did not start, press Ctrl+P (or Cmd+P) there.");
      }
    } catch (e) {
      tab?.close();
      setError(financeErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function share() {
    setBusy("share");
    setError(null);
    setNotice(null);
    try {
      const url = await receiptUrl();
      const text = receiptShareText({ receiptNumber, studentName, amountLabel, url });
      if (typeof navigator !== "undefined" && "share" in navigator) {
        await navigator.share({
          title: receiptNumber ? `Receipt ${receiptNumber}` : "Payment receipt",
          text,
          url,
        });
      } else {
        // No system share sheet (most desktop browsers): WhatsApp is how
        // Nigerian schools actually send receipts to parents.
        window.open(receiptWhatsAppUrl(text), "_blank", "noopener,noreferrer");
      }
    } catch (e) {
      // A dismissed share sheet is not an error worth alarming anyone with.
      if (e instanceof DOMException && e.name === "AbortError") return;
      setError(financeErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function copyLink() {
    setBusy("copy");
    setError(null);
    setNotice(null);
    try {
      const url = await receiptUrl();
      await navigator.clipboard.writeText(
        receiptShareText({ receiptNumber, studentName, amountLabel, url }),
      );
      setNotice("Receipt link copied. It works for 15 minutes.");
    } catch (e) {
      setError(financeErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const spinner = <Loader2 className="h-4 w-4 animate-spin" aria-hidden />;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size={size} variant="outline" disabled={busy !== null} onClick={() => void openInTab(false)}>
          {busy === "view" ? spinner : <Receipt className="h-4 w-4" aria-hidden />}
          View receipt
        </Button>
        <Button type="button" size={size} variant="outline" disabled={busy !== null} onClick={() => void openInTab(true)}>
          {busy === "print" ? spinner : <Printer className="h-4 w-4" aria-hidden />}
          Print receipt
        </Button>
        <Button type="button" size={size} variant="outline" disabled={busy !== null} onClick={() => void share()}>
          {busy === "share" ? spinner : <Share2 className="h-4 w-4" aria-hidden />}
          Share receipt
        </Button>
        <Button type="button" size={size} variant="ghost" disabled={busy !== null} onClick={() => void copyLink()}>
          {busy === "copy" ? spinner : <Copy className="h-4 w-4" aria-hidden />}
          Copy link
        </Button>
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <MessageCircle className="h-3.5 w-3.5" aria-hidden />
        Sharing sends a link that works for 15 minutes — send it while the parent is expecting it.
      </p>
      {notice && <p className="text-xs text-muted-foreground" role="status">{notice}</p>}
      {error && <InlineAlert>{error}</InlineAlert>}
    </div>
  );
}
