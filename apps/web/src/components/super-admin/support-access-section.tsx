"use client";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ApiError, proxyFetch } from "@/lib/api-client";
import { withBasePath } from "@/lib/base-path";

// Guided-setup entry: reason required, 60-minute setup-only session.
// The Next proxy sets the HttpOnly staff cookie from the API response and
// strips the token; it never reaches page JavaScript.
export function SupportAccessSection({ schoolId, schoolName }: { schoolId: string; schoolName: string }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  async function enter() {
    if (reason.trim().length < 10) { toast.error("Give a reason (at least 10 characters)."); return; }
    if (!window.confirm(`Enter ${schoolName} for guided setup? Access is setup-only, expires in 60 minutes, every action is audited.`)) return;
    setBusy(true);
    try {
      await proxyFetch(`/api/platform-admin/schools/${schoolId}/support-access`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) });
      window.location.replace(withBasePath("/settings"));
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Could not start support access.");
      setBusy(false);
    }
  }
  return (
    <section className="space-y-2 rounded-lg border p-3">
      <h3 className="font-medium">Support access — guided setup</h3>
      <p className="text-sm text-muted-foreground">Enter this school to configure profile, logo, classes, terms, fee catalogue, student CSV import, and staff + parents onboarding (invites and join links). No health, payroll, payment, administrator invite, role changes or deletes. Every action audited; expires in 60 minutes.</p>
      <Label htmlFor="support-reason">Reason for guided setup</Label>
      <textarea id="support-reason" className="w-full rounded-md border p-2 text-sm" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Guided onboarding: staff and parents setup" />
      <Button onClick={enter} disabled={busy}>{busy ? "Entering…" : "Enter for setup"}</Button>
    </section>
  );
}
