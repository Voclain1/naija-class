import { describe, expect, it } from "vitest";

import { receiptShareText, receiptWhatsAppUrl } from "./receipt-share";

describe("receiptShareText", () => {
  it("names the receipt, child and amount, and warns the link expires", () => {
    const text = receiptShareText({
      receiptNumber: "RCP-2026-0007",
      studentName: "Adaeze Okafor",
      amountLabel: "₦25,000.00",
      url: "https://example.test/receipt",
    });
    expect(text).toContain("Receipt RCP-2026-0007 for Adaeze Okafor (₦25,000.00)");
    expect(text).toContain("https://example.test/receipt");
    expect(text).toContain("15 minutes");
  });

  it("still reads clearly without a number or name", () => {
    const text = receiptShareText({ receiptNumber: null, url: "https://example.test/r" });
    expect(text).toContain("Payment receipt: https://example.test/r");
  });
});

describe("receiptWhatsAppUrl", () => {
  it("encodes the whole message for WhatsApp", () => {
    expect(receiptWhatsAppUrl("a b&c")).toBe("https://wa.me/?text=a%20b%26c");
  });
});
