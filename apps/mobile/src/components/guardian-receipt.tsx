import { useState } from "react";
import { shareGuardianReceipt } from "../lib/payments/guardian-receipt";
import { Button, Notice } from "./ui";

export function GuardianReceipt({ studentId, paymentId }: { studentId: string; paymentId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function download() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await shareGuardianReceipt(studentId, paymentId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open the receipt.");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button title="Download or share receipt" variant="secondary" loading={busy} disabled={busy} onPress={() => void download()} />
    {error && <Notice tone="danger">{error}</Notice>}
  </>;
}
