import { shareGuardianFile } from "./guardian-file";

export async function shareGuardianReceipt(studentId: string, paymentId: string) {
  await shareGuardianFile({
    path: `/portal/students/${encodeURIComponent(studentId)}/payments/${encodeURIComponent(paymentId)}/receipt.pdf`,
    prefix: "schoolkit-receipt",
    extension: "pdf",
    mimeType: "application/pdf",
    uti: "com.adobe.pdf",
    dialogTitle: "SchoolKit receipt",
    unavailable: "This receipt is unavailable.",
    notReady: "The receipt is still being prepared. Try again shortly.",
  });
}
