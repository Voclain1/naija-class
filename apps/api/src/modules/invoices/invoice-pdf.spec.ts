import { describe, expect, it } from "vitest";

import { buildInvoicePdf, type InvoicePdfData } from "./invoice-pdf.js";

function data(over: Partial<InvoicePdfData> = {}): InvoicePdfData {
  return {
    reference: "INV-1A2B3C4D",
    status: "PARTIALLY_PAID",
    supplementary: false,
    school: { name: "Greenfield (Ikeja) College", motto: null, address: "1 Allen Ave", phone: null, email: null },
    student: { name: "Ada Obi", admissionNumber: "GF/2026/001", className: "JSS 1A" },
    termLabel: "First Term 2026/2027",
    issuedAt: new Date("2026-09-01T09:00:00Z"),
    dueDate: "2026-09-30",
    items: [
      { categoryName: "Tuition", feeName: "Tuition", amount: 15_000_000, netAmount: 13_500_000 },
      { categoryName: "Levies", feeName: "Sports", amount: 250_000, netAmount: 250_000 },
    ],
    totalAmount: 15_250_000,
    totalDiscount: 1_500_000,
    totalDue: 13_750_000,
    totalPaid: 5_000_000,
    ...over,
  };
}
const asText = (b: Buffer) => b.toString("latin1");

describe("buildInvoicePdf", () => {
  it("writes a one-page PDF with the figures the API computed", () => {
    const text = asText(buildInvoicePdf(data()));
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(text).toContain("/Count 1");
    for (const needle of ["INV-1A2B3C4D", "Ada Obi", "GF/2026/001", "JSS 1A", "First Term 2026/2027", "Partially paid", "30 September 2026"]) {
      expect(text).toContain(needle);
    }
    expect(text).toContain("NGN 137,500.00"); // total due
    expect(text).toContain("NGN 50,000.00"); // paid
    expect(text).toContain("NGN 87,500.00"); // balance, derived from the two
    expect(text).toContain("Page 1 of 1");
  });

  it("escapes parentheses and backslashes in school-supplied text", () => {
    const text = asText(buildInvoicePdf(data({ school: { name: "A (B) \\ C", motto: null, address: null, phone: null, email: null } })));
    expect(text).toContain("(A \\(B\\) \\\\ C)");
  });

  it("replaces characters outside Latin-1 rather than corrupting the file", () => {
    const text = asText(buildInvoicePdf(data({ student: { name: "Ada ₦ \u{1F600}", admissionNumber: "1", className: null } })));
    expect(text).toContain("Ada ? ?");
  });

  it("paginates a long invoice and the xref offsets stay correct", () => {
    const items = Array.from({ length: 120 }, (_, i) => ({ categoryName: `Cat ${Math.floor(i / 10)}`, feeName: `Fee ${i}`, amount: 100_00, netAmount: 100_00 }));
    const pdf = buildInvoicePdf(data({ items }));
    const text = asText(pdf);
    const pages = Number(/\/Count (\d+)/.exec(text)![1]);
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain(`Page ${pages} of ${pages}`);
    expect(text).toContain("\\(continued\\)");
    // Every xref entry points at "<n> 0 obj".
    const xrefAt = Number(/startxref\n(\d+)/.exec(text)![1]);
    const entries = text.slice(xrefAt).split("\n").slice(3).filter((l) => /^\d{10} 00000 n/.test(l));
    entries.forEach((line, i) => {
      expect(text.slice(Number(line.slice(0, 10))).startsWith(`${i + 1} 0 obj`)).toBe(true);
    });
  });

  it("omits the discount row when there is none and never shows a negative balance", () => {
    const text = asText(buildInvoicePdf(data({ totalDiscount: 0, totalPaid: 99_000_000 })));
    expect(text).not.toContain("(Discounts)");
    expect(text).toContain("NGN 0.00");
  });
});
