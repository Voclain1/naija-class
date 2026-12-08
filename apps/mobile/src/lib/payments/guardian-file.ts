import * as Crypto from "expo-crypto";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { apiUrl, bearerHeader } from "../api/client";

// One way to hand a guardian a file the API built (a receipt or invoice PDF, an
// invoices zip): download it to the app's private cache with the guardian's
// bearer token, check the server really answered with the file type the path
// promises, open the share sheet, and delete the copy whatever happens. A
// download that came back as anything else (an error body, a login page) is
// never shared.
export interface GuardianFileSpec {
  /** API path, e.g. `/portal/students/<id>/invoices.zip`. */
  path: string;
  /** Cache file name prefix and extension, e.g. `schoolkit-invoice` + `pdf`. */
  prefix: string;
  extension: "pdf" | "zip";
  mimeType: "application/pdf" | "application/zip";
  uti: "com.adobe.pdf" | "public.zip-archive";
  dialogTitle: string;
  /** Shown when the file is not available (404, 401, wrong type). */
  unavailable: string;
  /** Shown for a 409 (the file exists but is not ready yet), if the file can be in that state. */
  notReady?: string;
}

export async function shareGuardianFile(spec: GuardianFileSpec): Promise<void> {
  if (!FileSystem.cacheDirectory || !(await Sharing.isAvailableAsync())) throw new Error("File sharing is unavailable on this device.");
  const file = FileSystem.cacheDirectory + `${spec.prefix}-${Crypto.randomUUID()}.${spec.extension}`;
  try {
    const result = await FileSystem.downloadAsync(apiUrl(spec.path), file, { headers: bearerHeader() });
    if (result.status === 409 && spec.notReady) throw new Error(spec.notReady);
    const type = Object.entries(result.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
    if (result.status !== 200 || type?.split(";")[0] !== spec.mimeType) throw new Error(spec.unavailable);
    await Sharing.shareAsync(result.uri, { mimeType: spec.mimeType, UTI: spec.uti, dialogTitle: spec.dialogTitle });
  } finally {
    await FileSystem.deleteAsync(file, { idempotent: true }).catch(() => undefined);
  }
}
