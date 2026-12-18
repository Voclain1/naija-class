// Sharing a receipt from the web (#634).
//
// The receipt link the API hands out is signed and lives for 15 minutes
// (RECEIPT_URL_TTL_SECONDS) — it is a viewing link, not a permanent family
// link. The share text therefore says so in plain words, so a parent who
// opens it late knows to ask the school to send it again rather than
// assuming the receipt is gone. Pure, with a sibling spec.

export function receiptShareText(input: {
  receiptNumber: string | null;
  studentName?: string | null;
  amountLabel?: string | null;
  url: string;
}): string {
  const parts = [
    input.receiptNumber ? `Receipt ${input.receiptNumber}` : "Payment receipt",
    input.studentName?.trim() ? `for ${input.studentName.trim()}` : null,
    input.amountLabel?.trim() ? `(${input.amountLabel.trim()})` : null,
  ].filter(Boolean);
  return `${parts.join(" ")}: ${input.url}\nThis link works for 15 minutes. If it has expired, ask the school to share the receipt again.`;
}

export function receiptWhatsAppUrl(text: string): string {
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}
