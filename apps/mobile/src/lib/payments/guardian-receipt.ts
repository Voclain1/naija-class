import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { apiUrl, bearerHeader } from "../api/client";

export async function shareGuardianReceipt(studentId: string, paymentId: string) {
  if (!FileSystem.cacheDirectory || !(await Sharing.isAvailableAsync())) throw new Error("File sharing is unavailable on this device.");
  const file = FileSystem.cacheDirectory + `schoolkit-receipt-${Crypto.randomUUID()}.pdf`;
  try {
    const result = await FileSystem.downloadAsync(apiUrl(`/portal/students/${encodeURIComponent(studentId)}/payments/${encodeURIComponent(paymentId)}/receipt.pdf`), file, {
      headers: bearerHeader(),
    });
    if (result.status === 409) throw new Error("The receipt is still being prepared. Try again shortly.");
    const type = Object.entries(result.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
    if (result.status !== 200 || type?.split(";")[0] !== "application/pdf") throw new Error("This receipt is unavailable.");
    await Sharing.shareAsync(result.uri, { mimeType: "application/pdf", UTI: "com.adobe.pdf", dialogTitle: "SchoolKit receipt" });
  } finally {
    await FileSystem.deleteAsync(file, { idempotent: true }).catch(() => undefined);
  }
}
