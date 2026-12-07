import { shareGuardianFile } from "./guardian-file";

/** One invoice as a PDF, through the share sheet. The API refuses drafts and other children's invoices. */
export async function shareGuardianInvoice(studentId: string, invoiceId: string) {
  await shareGuardianFile({
    path: `/portal/students/${encodeURIComponent(studentId)}/invoices/${encodeURIComponent(invoiceId)}/invoice.pdf`,
    prefix: "schoolkit-invoice",
    extension: "pdf",
    mimeType: "application/pdf",
    uti: "com.adobe.pdf",
    dialogTitle: "SchoolKit invoice",
    unavailable: "This invoice is unavailable. Refresh and try again.",
  });
}

/** Every issued invoice of one child, as a zip of PDFs. */
export async function shareGuardianInvoicesZip(studentId: string) {
  await shareGuardianFile({
    path: `/portal/students/${encodeURIComponent(studentId)}/invoices.zip`,
    prefix: "schoolkit-invoices",
    extension: "zip",
    mimeType: "application/zip",
    uti: "public.zip-archive",
    dialogTitle: "SchoolKit invoices",
    unavailable: "The invoices are unavailable. Refresh and try again.",
  });
}
