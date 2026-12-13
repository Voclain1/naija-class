import type { Response } from "express";

/** One place for the headers every receipt download carries. */
export function sendReceiptPdf(res: Response, filename: string, pdf: Buffer): void {
  res
    .status(200)
    .set({
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Length": String(pdf.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    })
    .end(pdf);
}
