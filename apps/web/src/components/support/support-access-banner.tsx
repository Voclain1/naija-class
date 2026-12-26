"use client";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { proxyFetch } from "@/lib/api-client";
import { withBasePath } from "@/lib/base-path";

// Non-dismissible banner shown for the whole support session. Mount in the
// admin shell above page content; data comes from /auth/me supportAccess.
export function SupportAccessBanner({ schoolName, expiresAt }: { schoolName: string; expiresAt: string }) {
  const [busy, setBusy] = useState(false);
  async function exit() {
    setBusy(true);
    try { await proxyFetch("/api/platform-admin/support-access/exit", { method: "POST", body: JSON.stringify({}) }); } catch { /* cookie cleared by proxy regardless */ }
    window.location.replace(withBasePath("/super-admin/dashboard/schools"));
  }
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500 bg-amber-50 p-3 text-sm text-amber-950 print:hidden" role="alert">
      <span><strong>Support access:</strong> you are inside {schoolName} for guided setup only. Expires {new Date(expiresAt).toLocaleTimeString("en-NG")}. Every action is audited.</span>
      <Button size="sm" variant="outline" onClick={exit} disabled={busy}>{busy ? "Exiting…" : "Exit support access"}</Button>
    </div>
  );
}
