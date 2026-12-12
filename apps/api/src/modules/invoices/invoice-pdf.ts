import { invoicePayableBalance } from "@school-kit/types";

import { formatNgn } from "../payments/receipt-pdf.js";

// A dependency-free, paginated invoice PDF, built the same way (and for the same
// reasons) as the receipt PDF: the API process has no browser, the layout is
// fixed, only the standard Helvetica fonts are used, and nothing school-supplied
// can inject active content. Every figure is passed in already computed by the
// API (kobo); this file only formats.

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 50;
const BOTTOM = 80;

export interface InvoicePdfItem {
  categoryName: string;
  feeName: string;
  amount: number; // kobo, before discount
  netAmount: number; // kobo, after discount
}

export interface InvoicePdfData {
  reference: string;
  status: string;
  supplementary: boolean;
  school: { name: string; motto: string | null; address: string | null; phone: string | null; email: string | null };
  student: { name: string; admissionNumber: string; className: string | null };
  termLabel: string | null;
  issuedAt: Date | null;
  dueDate: string | null; // ISO date
  items: InvoicePdfItem[];
  totalAmount: number;
  totalDiscount: number;
  totalDue: number;
  totalPaid: number;
}

const STATUS_LABEL: Record<string, string> = {
  DRAFT: "Draft",
  ISSUED: "Issued",
  PARTIALLY_PAID: "Partially paid",
  PAID: "Paid",
  OVERDUE: "Overdue",
  CANCELLED: "Cancelled",
  REFUNDED: "Refunded",
};

function latin1(s: string): string {
  return Array.from(s)
    .map((ch) => (ch.charCodeAt(0) > 255 || ch.charCodeAt(0) < 32 ? "?" : ch))
    .join("");
}
function esc(s: string): string {
  return latin1(s).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
function clip(s: string, max: number): string {
  const t = latin1(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

/** Helvetica width in points for a figure such as "1,234.50" (digits 556, "," and "." 278). */
function figureWidth(s: string, size: number): number {
  let units = 0;
  for (const ch of s) units += ch >= "0" && ch <= "9" ? 556 : ch === "," || ch === "." || ch === " " ? 278 : 600;
  return (units * size) / 1000;
}

/** Kobo as "1,234.50": the column heading says NGN. */
function figure(kobo: number): string {
  return formatNgn(kobo).replace(/^NGN /, "");
}

function formatDate(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "long", year: "numeric" }).format(d);
}
function formatIsoDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return formatDate(new Date(Date.UTC(y!, m! - 1, d!, 12)));
}

export function buildInvoicePdf(r: InvoicePdfData): Buffer {
  const pages: string[][] = [];
  let ops: string[] = [];
  let y = 0;

  const text = (s: string, x: number, yy: number, size = 10, bold = false) =>
    ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${x} ${yy} Td (${esc(s)}) Tj ET`);
  const right = (s: string, xRight: number, yy: number, size = 10, bold = false) =>
    text(s, Math.round((xRight - figureWidth(s, size)) * 10) / 10, yy, size, bold);
  const rule = (yy: number) => ops.push(`0.6 w ${MARGIN} ${yy} m ${PAGE_W - MARGIN} ${yy} l S`);

  // WinAnsi encodes an em dash as byte 0x97.
  const cancelled = r.status === "CANCELLED";
  const notice = cancelled ? "CANCELLED / VOID \x97 DO NOT PAY" : null;

  const COL_AMOUNT = 400;
  const COL_DISCOUNT = 480;
  const COL_NET = PAGE_W - MARGIN;

  function tableHead() {
    text("Fee", MARGIN, y, 9, true);
    right("Amount (NGN)", COL_AMOUNT, y, 9, true);
    right("Discount", COL_DISCOUNT, y, 9, true);
    right("Net fees", COL_NET, y, 9, true);
    y -= 6;
    rule(y);
    y -= 16;
  }
  function newPage(withTableHead: boolean) {
    ops = [];
    pages.push(ops);
    y = PAGE_H - 60;
    if (pages.length > 1) {
      text(`${clip(r.school.name, 50)} - invoice ${r.reference} (continued)`, MARGIN, y, 9);
      y -= 24;
    }
    if (notice) {
      ops.push("0.98 0.89 0.89 rg", `${MARGIN} ${y - 9} ${PAGE_W - 2 * MARGIN} 27 re f`, "0.55 0.08 0.08 rg");
      text(notice, MARGIN + 10, y, 12, true);
      ops.push("0 g");
      y -= 38;
    }
    if (withTableHead) tableHead();
  }

  newPage(false);
  text(r.school.name, MARGIN, y, 18, true);
  y -= 18;
  for (const line of [r.school.address, [r.school.phone, r.school.email].filter(Boolean).join("  |  "), r.school.motto]) {
    if (line) {
      text(line, MARGIN, y, 9);
      y -= 13;
    }
  }
  y -= 6;
  rule(y);
  y -= 30;
  text(r.supplementary ? "INVOICE (SUPPLEMENTARY)" : "INVOICE", MARGIN, y, 14, true);
  y -= 28;

  const meta = (label: string, value: string, bold = false) => {
    text(label, MARGIN, y, 10);
    text(value, 190, y, 11, bold);
    y -= 19;
  };
  meta("Invoice reference", r.reference, true);
  meta("Status", STATUS_LABEL[r.status] ?? r.status);
  meta("Student", r.student.name);
  meta("Admission number", r.student.admissionNumber);
  if (r.student.className) meta("Class", r.student.className);
  if (r.termLabel) meta("Term", r.termLabel);
  if (r.issuedAt) meta("Issued", formatDate(r.issuedAt));
  if (r.dueDate) meta("Due date", formatIsoDate(r.dueDate));
  y -= 10;

  tableHead();
  let lastCategory: string | null = null;
  for (const item of r.items) {
    const needsCategory = item.categoryName !== lastCategory;
    if (y < BOTTOM + 40 + (needsCategory ? 14 : 0)) {
      newPage(true);
      lastCategory = null;
    }
    if (item.categoryName !== lastCategory) {
      text(clip(item.categoryName, 60), MARGIN, y, 8);
      y -= 13;
      lastCategory = item.categoryName;
    }
    text(clip(item.feeName, 44), MARGIN + 8, y, 10);
    right(figure(item.amount), COL_AMOUNT, y);
    right(item.amount > item.netAmount ? `-${figure(item.amount - item.netAmount)}` : "-", COL_DISCOUNT, y);
    right(figure(item.netAmount), COL_NET, y);
    y -= 16;
  }

  if (y < BOTTOM + 130) newPage(false);
  y -= 4;
  rule(y);
  y -= 22;
  const total = (label: string, kobo: number, bold = false) => {
    text(label, 300, y, 10, bold);
    right(formatNgn(kobo), COL_NET, y, bold ? 11 : 10, bold);
    y -= 19;
  };
  total("Total fees", r.totalAmount);
  if (r.totalDiscount > 0) total("Discounts", -r.totalDiscount);
  total(cancelled ? "Original total due" : "Total due", r.totalDue, true);
  total("Paid to date", r.totalPaid);
  total("Payable balance", invoicePayableBalance(r), true);

  // Footer on every page, now that the page count is known.
  pages.forEach((page, index) => {
    ops = page;
    rule(BOTTOM - 14);
    text("Generated by SchoolKit. Figures are those frozen on the invoice when it was issued.", MARGIN, BOTTOM - 30, 8);
    right(`Page ${index + 1} of ${pages.length}`, PAGE_W - MARGIN, BOTTOM - 30, 8);
  });

  // Objects: 1 catalog, 2 pages, 3 regular font, 4 bold font, then (page, content) pairs.
  const kids = pages.map((_, i) => `${5 + i * 2} 0 R`).join(" ");
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  pages.forEach((page, i) => {
    const content = page.join("\n");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    );
  });

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${off.toString().padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
