"use client";

// Student wallet settings (docs/modules/student-credit.md): owner/admin
// self-serve toggle (off by default), parent payment preference and
// auto-apply, in Settings → Finance → Payments. The server re-checks the
// owner/admin role on save; this card only renders what the config DTO
// says. Turning the wallet off never strands existing balances.

import { Loader2, PiggyBank } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import type {
  StudentCreditAutoApplyMode,
  StudentCreditConfigDto,
  StudentWalletPaymentPreference,
} from "@school-kit/types";
import { STUDENT_WALLET_PAYMENT_PREFERENCES } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { ApiError } from "@/lib/api-client";
import {
  AUTO_APPLY_LABELS,
  PAYMENT_PREFERENCE_DESCRIPTIONS,
  PAYMENT_PREFERENCE_LABELS,
} from "@/lib/finance/student-credit";
import {
  getStudentCreditConfig,
  setStudentCreditConfig,
} from "@/lib/finance/student-credit-api";
import { cn } from "@/lib/utils";

const SELECT_CLASSES =
  "min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50";

export function StudentWalletSettings() {
  const [config, setConfig] = useState<StudentCreditConfigDto | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [preference, setPreference] =
    useState<StudentWalletPaymentPreference>("INVOICE_FIRST");
  const [autoApply, setAutoApply] = useState<StudentCreditAutoApplyMode>("OFF");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const fresh = await getStudentCreditConfig();
      setConfig(fresh);
      setEnabled(fresh.schoolEnabled);
      setPreference(fresh.paymentPreference);
      setAutoApply(fresh.autoApply);
    } catch (loadError) {
      setError(
        loadError instanceof ApiError
          ? loadError.message
          : "Could not load student wallet settings.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = Boolean(
    config &&
      (enabled !== config.schoolEnabled ||
        preference !== config.paymentPreference ||
        autoApply !== config.autoApply),
  );

  async function save() {
    setSaving(true);
    try {
      const saved = await setStudentCreditConfig({
        enabled,
        paymentPreference: preference,
        autoApply,
      });
      setConfig(saved);
      setEnabled(saved.schoolEnabled);
      setPreference(saved.paymentPreference);
      setAutoApply(saved.autoApply);
      setConfirming(false);
      toast.success(
        saved.schoolEnabled
          ? "Student wallet is on for your school."
          : "Student wallet settings saved. The wallet is off.",
      );
    } catch (saveError) {
      toast.error(
        saveError instanceof ApiError
          ? saveError.message
          : "Couldn't save student wallet settings — try again.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      aria-label="Student wallet settings"
      className="flex flex-col gap-4 rounded-md border bg-card p-4"
    >
      <div className="flex items-start gap-3">
        <PiggyBank className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
        <div className="min-w-0">
          <h2 className="text-sm font-medium">Student wallet</h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Hold money for a student — for example when a parent overpays —
            and apply it to a later invoice, refund it, or move it if it was
            paid for the wrong child. Every movement is recorded. The wallet
            is off until you turn it on, and turning it off later never
            removes money already held.
          </p>
        </div>
      </div>

      {loading ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading wallet settings…
        </p>
      ) : error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}{" "}
          <button type="button" className="underline" onClick={() => void load()}>
            Retry
          </button>
        </p>
      ) : config ? (
        <>
          {config.platformDisabled && (
            <p
              role="status"
              className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
            >
              The student wallet is temporarily switched off by SchoolKit for
              every school. Your choice below is saved, but new wallet money
              cannot be added until SchoolKit switches it back on. Existing
              balances stay visible and refundable.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
            <div className="min-w-0">
              <span className="text-sm font-medium">Use student wallets</span>
              <span className="block text-xs text-muted-foreground">
                {enabled
                  ? "On — overpayments are held in the student's wallet."
                  : "Off — overpayments stay in the unapplied-funds queue as today."}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="Use student wallets"
              disabled={saving || !config.canConfigureWallet}
              onClick={() => setEnabled((value) => !value)}
              className={cn(
                "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors",
                enabled ? "bg-emerald-600" : "bg-muted-foreground/30",
                !config.canConfigureWallet && "opacity-50",
              )}
            >
              <span
                className={cn(
                  "inline-block h-5 w-5 transform rounded-full bg-background shadow transition-transform",
                  enabled ? "translate-x-5" : "translate-x-0.5",
                )}
              />
            </button>
          </div>

          <fieldset className="grid gap-2">
            <legend className="text-sm font-medium">
              How parents are presented payment choices
            </legend>
            {STUDENT_WALLET_PAYMENT_PREFERENCES.map((option) => (
              <label
                key={option}
                className={cn(
                  "flex min-h-11 cursor-pointer items-start gap-3 rounded-md border p-3",
                  preference === option && "border-primary/40 bg-primary/5",
                )}
              >
                <input
                  type="radio"
                  name="student-wallet-payment-preference"
                  value={option}
                  checked={preference === option}
                  disabled={saving || !config.canConfigureWallet}
                  onChange={() => setPreference(option)}
                  className="mt-1 size-4 shrink-0"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {PAYMENT_PREFERENCE_LABELS[option]}
                    {option === "INVOICE_FIRST" ? " (default)" : ""}
                  </span>
                  <span className="block text-xs leading-5 text-muted-foreground">
                    {PAYMENT_PREFERENCE_DESCRIPTIONS[option]}
                  </span>
                </span>
              </label>
            ))}
            <p className="text-xs leading-5 text-muted-foreground">
              Parents still pay invoices as they do today; this setting
              records which choice your school wants presented first. It
              does not by itself let parents add money to a wallet.
            </p>
          </fieldset>

          <div className="grid gap-1">
            <label htmlFor="student-wallet-auto-apply" className="text-sm font-medium">
              When a new invoice is issued
            </label>
            <select
              id="student-wallet-auto-apply"
              className={SELECT_CLASSES}
              value={autoApply}
              disabled={saving || !config.canConfigureWallet}
              onChange={(event) =>
                setAutoApply(event.target.value as StudentCreditAutoApplyMode)
              }
            >
              {(Object.keys(AUTO_APPLY_LABELS) as StudentCreditAutoApplyMode[]).map(
                (mode) => (
                  <option key={mode} value={mode}>
                    {AUTO_APPLY_LABELS[mode]}
                  </option>
                ),
              )}
            </select>
          </div>

          {!config.canConfigureWallet && (
            <p className="text-xs text-muted-foreground">
              Only an owner or admin can change these settings.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              disabled={!dirty || saving || !config.canConfigureWallet}
              onClick={() => setConfirming(true)}
            >
              Save student wallet settings
            </Button>
            {dirty && <span className="text-xs text-amber-700">Unsaved change.</span>}
          </div>

          <Dialog open={confirming} onOpenChange={setConfirming}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>
                  {enabled && !config.schoolEnabled
                    ? "Turn on student wallets?"
                    : !enabled && config.schoolEnabled
                      ? "Turn off student wallets?"
                      : "Save student wallet settings?"}
                </DialogTitle>
                <DialogDescription>
                  {enabled
                    ? "Overpayments will be held in each student's wallet and can be applied to later invoices. Parents will see money held for their child."
                    : "No new money will be added to student wallets. Money already held stays visible and can still be refunded or reversed — no family's money is removed."}{" "}
                  Payment preference: {PAYMENT_PREFERENCE_LABELS[preference]}.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </Button>
                <Button type="button" disabled={saving} onClick={() => void save()}>
                  {saving && <Loader2 className="mr-1 h-4 w-4 animate-spin" aria-hidden />}
                  {saving ? "Saving…" : "Confirm and save"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </section>
  );
}
