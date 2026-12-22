"use client";

import { useState } from "react";
import { toast } from "sonner";

import type { PlatformAdminResendSyncResult } from "@school-kit/types";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ApiError, proxyFetch } from "@/lib/api-client";

// Resend audience sync: dry-run counts first, then one sync click. Counts
// only — the API never returns an email address to this console.
export function ResendSyncCard() {
  const [busy, setBusy] = useState<"dry" | "sync" | null>(null);
  const [result, setResult] = useState<PlatformAdminResendSyncResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(dryRun: boolean) {
    setBusy(dryRun ? "dry" : "sync");
    setError(null);
    try {
      const res = await proxyFetch<PlatformAdminResendSyncResult>(
        `/api/platform-admin/resend-sync/${dryRun ? "dry-run" : "sync"}`,
        { method: "POST", body: JSON.stringify({}) },
      );
      setResult(res);
      if (!dryRun) {
        toast.success(
          `Resend sync done — ${res.created} new, ${res.updated} updated${res.failed ? `, ${res.failed} failed` : ""}.`,
        );
      }
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Could not reach the server. Try again in a moment.",
      );
    } finally {
      setBusy(null);
    }
  }

  const canSync =
    result?.dryRun === true && result.resendConfigured && !result.resendError;

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 pt-6">
        <div>
          <h2 className="text-base font-semibold">Resend audience</h2>
          <p className="text-sm text-muted-foreground">
            Sync registered school owners and setup-call bookers into Resend
            segments for the newsletter. Test schools and opted-out schools
            are excluded, and anyone already unsubscribed in Resend stays
            unsubscribed.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy !== null}
            onClick={() => run(true)}
          >
            {busy === "dry" ? "Counting…" : "Dry run — count contacts"}
          </Button>
          <Button disabled={busy !== null || !canSync} onClick={() => run(false)}>
            {busy === "sync" ? "Syncing…" : "Sync to Resend"}
          </Button>
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        {result ? (
          <div className="text-sm text-muted-foreground">
            <p>
              {result.contacts} contacts ({result.ownerContacts} school
              owners, {result.setupCallContacts} setup-call bookers, deduped)
              from {result.schoolsScanned} schools; {result.schoolsExcluded}{" "}
              schools excluded
              {result.excludedOptedOut
                ? `, including ${result.excludedOptedOut} with email off`
                : ""}
              .
            </p>
            {result.existingInResend !== null ? (
              <p>
                {result.existingInResend} already in Resend,{" "}
                {result.newToResend} new
                {result.unsubscribedPreserved
                  ? `, ${result.unsubscribedPreserved} unsubscribed and kept that way`
                  : ""}
                .
              </p>
            ) : null}
            {result.resendError ? (
              <p className="text-destructive">
                {result.resendError === "RESEND_RESTRICTED_KEY"
                  ? "The Resend key on the server is send-only. Contacts sync needs a full-access key in RESEND_API_KEY."
                  : result.resendError === "RESEND_NOT_CONFIGURED"
                    ? "RESEND_API_KEY is not configured on the server."
                    : "Resend could not be read just now. Try the dry run again."}
              </p>
            ) : null}
            {!result.dryRun ? (
              <p>
                Synced: {result.created} created, {result.updated} updated,{" "}
                {result.segmentAdds} segment adds
                {result.failed ? `, ${result.failed} failed` : ""}. Segments:{" "}
                {result.segments.join(", ")}.
              </p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
