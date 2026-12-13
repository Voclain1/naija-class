import type { Response } from "express";

/** One place for the headers every invoice download carries (PDF or zip). */
export function sendInvoiceFile(res: Response, kind: "pdf" | "zip", filename: string, body: Buffer): void {
  res
    .status(200)
    .set({
      "Content-Type": kind === "pdf" ? "application/pdf" : "application/zip",
      "Content-Disposition": `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]+/g, "-")}"`,
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
    })
    .end(body);
}
