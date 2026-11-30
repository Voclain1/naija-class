"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { updateBankTransferSettingsSchema, type BankTransferSettingsDto } from "@school-kit/types";
import { TransferField } from "@school-kit/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getTransferSettings, updateTransferSettings } from "@/lib/finance/bank-transfers-api";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { hasPermission } from "@/lib/auth/has-permission";

export function DirectBankTransferSettings() {
  const { roles, permissions } = useAuth();
  const mayRead = roles.some((r) => ["owner", "admin", "bursar"].includes(r.key)) && hasPermission(permissions, "payment.read");
  const mayWrite = roles.some((r) => ["owner", "admin"].includes(r.key)) && hasPermission(permissions, "school.update");
  const [settings, setSettings] = useState<BankTransferSettingsDto>();
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);

  useEffect(() => {
    if (!mayRead) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setUnavailable(false);
    void getTransferSettings(controller.signal).then((value) => {
      if (!controller.signal.aborted) setSettings(value);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && [403, 404].includes(cause.status)) setUnavailable(true);
      else setError("Could not load bank transfer settings.");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [mayRead, version]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || !mayWrite || saving.current) return;
    const form = new FormData(event.currentTarget);
    const changed = Object.fromEntries(["bankName", "accountName", "accountNumber"].flatMap((key) => {
      const name = key as "bankName" | "accountName" | "accountNumber";
      const value = String(form.get(name) ?? "").trim();
      return value !== (settings[name] ?? "") ? [[name, value]] : [];
    }));
    const enabled = form.get("enabled") === "on";
    const password = String(form.get("currentPassword") ?? "");
    const update = updateBankTransferSettingsSchema.safeParse({
      ...changed,
      ...(enabled !== settings.enabled ? { enabled } : {}),
      ...(password ? { currentPassword: password } : {}),
    });
    setSaved(false);
    if (!update.success) {
      setError("Enter a valid bank name, account name and 10-digit account number, or change the opt-in setting.");
      return;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      setSettings(await updateTransferSettings(update.data));
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === "REAUTHENTICATION_REQUIRED"
        ? "Enter your current password to authorize this change."
        : cause instanceof Error ? cause.message : "Could not save settings.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  if (!mayRead || unavailable) return null;
  return <section className="grid gap-4 rounded-xl border bg-card p-5" aria-labelledby="direct-transfer-settings">
    <div><h2 id="direct-transfer-settings" className="text-lg font-semibold">Direct bank transfer checkout</h2>
      <p className="text-sm text-muted-foreground">Parents transfer to the school’s bank account. Staff verify the bank credit before recording payment. Paystack settings are separate.</p></div>
    {loading && <p role="status" className="text-sm">Loading bank transfer settings…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!loading && !settings && error && <Button type="button" variant="outline" onClick={() => setVersion((v) => v + 1)}>Retry</Button>}
    {settings && <>
      <p role="status" className="text-sm font-medium">{settings.effective ? "Available to guardians"
        : !settings.platformFeatureEnabled ? "Awaiting SchoolKit rollout" : settings.destinationComplete ? "Turned off for guardians" : "Bank details incomplete"}</p>
      <p className="rounded-lg bg-accent p-3 text-sm">These details route real payments. Verify them against the school’s bank statement before you save. Changes also update the bank details shared with families.</p>
      <form key={JSON.stringify(settings)} onSubmit={save} className="grid gap-4">
        <fieldset disabled={!mayWrite || busy} className="grid gap-4">
          <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
            <input type="checkbox" name="enabled" defaultChecked={settings.enabled} /> Offer direct bank transfer
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <TransferField title="Bank name"><Input name="bankName" maxLength={100} defaultValue={settings.bankName ?? ""} /></TransferField>
            <TransferField title="Account name"><Input name="accountName" maxLength={150} defaultValue={settings.accountName ?? ""} /></TransferField>
            <TransferField title="Account number"><Input name="accountNumber" inputMode="numeric" pattern="[0-9]{10}" maxLength={10} defaultValue={settings.accountNumber ?? ""} /></TransferField>
            {mayWrite && <TransferField title="Current password to authorize bank detail changes"><Input name="currentPassword" type="password" autoComplete="current-password" maxLength={200} /></TransferField>}
          </div>
          {mayWrite && <Button className="justify-self-start" type="submit">{busy ? "Saving…" : "Save bank transfer settings"}</Button>}
        </fieldset>
      </form>
      {saved && <p role="status" className="text-sm text-primary">Bank transfer settings saved.</p>}
    </>}
  </section>;
}
