"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  SETTLEMENT_SECTION_LABELS,
  updateSectionSettlementSchema,
  type SectionSettlementAccountDto,
  type SettlementSection,
} from "@school-kit/types";
import { TransferField } from "@school-kit/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  deleteSectionSettlement,
  getSectionSettlements,
  updateSectionSettlement,
} from "@/lib/finance/bank-transfers-api";
import { ApiError } from "@/lib/api-client";
import { useAuth } from "@/lib/auth/use-auth";
import { hasPermission } from "@/lib/auth/has-permission";

// Section settlement accounts (docs/modules/section-settlement-routing.md).
// Only for schools that keep Nursery & Primary money and Secondary money in
// different bank accounts. A section left unconfigured keeps using the
// school account above; a configured section is authoritative — its parents
// are never shown the other account.
export function SectionSettlementSettings() {
  const { roles, permissions } = useAuth();
  const mayRead =
    roles.some((r) => ["owner", "admin", "bursar"].includes(r.key)) &&
    hasPermission(permissions, "payment.read");
  const mayWrite =
    roles.some((r) => ["owner", "admin"].includes(r.key)) &&
    hasPermission(permissions, "school.update");
  const [sections, setSections] = useState<SectionSettlementAccountDto[]>();
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<SettlementSection | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);

  useEffect(() => {
    if (!mayRead) return;
    const controller = new AbortController();
    void getSectionSettlements(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setSections(value.sections);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not load section accounts.");
      });
    return () => controller.abort();
  }, [mayRead]);

  async function save(section: SettlementSection, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!mayWrite || saving.current) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    const parsed = updateSectionSettlementSchema.safeParse({
      bankName: text("bankName"),
      accountName: text("accountName"),
      accountNumber: text("accountNumber"),
      bankDetailsEnabled: form.get("bankDetailsEnabled") === "on",
      paystackSubaccountCode: text("paystackSubaccountCode"),
      paystackSplitCode: text("paystackSplitCode"),
      paystackPaymentsEnabled: form.get("paystackPaymentsEnabled") === "on",
      ...(String(form.get("currentPassword") ?? "")
        ? { currentPassword: String(form.get("currentPassword")) }
        : {}),
    });
    setSaved(null);
    if (!parsed.success) {
      setError("Check the account details: account number must be exactly 10 digits.");
      return;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const value = await updateSectionSettlement(section, parsed.data);
      setSections(value.sections);
      setSaved(section);
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.code === "REAUTHENTICATION_REQUIRED"
          ? "Enter your current password to authorize this change."
          : cause instanceof Error
            ? cause.message
            : "Could not save section account.",
      );
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  async function remove(section: SettlementSection, form: HTMLFormElement) {
    if (!mayWrite || saving.current) return;
    const password = String(new FormData(form).get("currentPassword") ?? "");
    if (!password) {
      setError("Enter your current password to remove a section account.");
      return;
    }
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const value = await deleteSectionSettlement(section, password);
      setSections(value.sections);
      setSaved(section);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove section account.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  if (!mayRead) return null;
  return (
    <section
      className="grid gap-4 rounded-xl border bg-card p-5"
      aria-labelledby="section-settlement-settings"
    >
      <div>
        <h2 id="section-settlement-settings" className="text-lg font-semibold">
          Separate accounts by section
        </h2>
        <p className="text-sm text-muted-foreground">
          Only if Nursery &amp; Primary and Secondary keep money in different bank
          accounts. Parents are shown their own section&apos;s account. A section
          you leave empty keeps using the school account above.
        </p>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!sections && !error && (
        <p role="status" className="text-sm">
          Loading section accounts…
        </p>
      )}
      {sections?.map((account) => (
        <form
          key={`${account.section}-${JSON.stringify(account)}`}
          className="grid gap-3 rounded-lg border p-4"
          onSubmit={(event) => void save(account.section, event)}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-medium">{SETTLEMENT_SECTION_LABELS[account.section]}</h3>
            <p role="status" className="text-sm text-muted-foreground">
              {account.configured
                ? account.destinationComplete && account.bankDetailsEnabled
                  ? "Parents see this account"
                  : "Configured — transfer not shown until details are complete and switched on"
                : "Uses the school account"}
            </p>
          </div>
          <fieldset disabled={!mayWrite || busy} className="grid gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <TransferField title="Bank name">
                <Input name="bankName" maxLength={100} defaultValue={account.bankName ?? ""} />
              </TransferField>
              <TransferField title="Account name">
                <Input name="accountName" maxLength={150} defaultValue={account.accountName ?? ""} />
              </TransferField>
              <TransferField title="Account number">
                <Input
                  name="accountNumber"
                  inputMode="numeric"
                  pattern="[0-9]{10}"
                  maxLength={10}
                  defaultValue={account.accountNumber ?? ""}
                />
              </TransferField>
              <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  name="bankDetailsEnabled"
                  defaultChecked={account.bankDetailsEnabled}
                />
                Show this account to {SETTLEMENT_SECTION_LABELS[account.section]} parents
              </label>
              <TransferField title="Paystack subaccount code (if separate)">
                <Input
                  name="paystackSubaccountCode"
                  maxLength={100}
                  defaultValue={account.paystackSubaccountCode ?? ""}
                />
              </TransferField>
              <TransferField title="Paystack split code">
                <Input
                  name="paystackSplitCode"
                  maxLength={100}
                  defaultValue={account.paystackSplitCode ?? ""}
                />
              </TransferField>
              <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  name="paystackPaymentsEnabled"
                  defaultChecked={account.paystackPaymentsEnabled}
                />
                Online payments settle to this section
              </label>
              {mayWrite && (
                <TransferField title="Current password to authorize account changes">
                  <Input
                    name="currentPassword"
                    type="password"
                    autoComplete="current-password"
                    maxLength={200}
                  />
                </TransferField>
              )}
            </div>
            {mayWrite && (
              <div className="flex flex-wrap gap-2">
                <Button type="submit">{busy ? "Saving…" : "Save section account"}</Button>
                {account.configured && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={(event) =>
                      void remove(account.section, event.currentTarget.form!)
                    }
                  >
                    Remove — use school account
                  </Button>
                )}
              </div>
            )}
          </fieldset>
          {saved === account.section && (
            <p role="status" className="text-sm text-primary">
              Section account saved.
            </p>
          )}
        </form>
      ))}
    </section>
  );
}
