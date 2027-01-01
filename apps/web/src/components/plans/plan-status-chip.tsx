"use client";
import Link from "next/link";
import { useAuth } from "@/lib/auth/use-auth";
import { planStatusChipLabel } from "@/lib/plans/plan-copy";
/** Persistent plan/status for owner/admin, sidebar + mobile drawer. */
export function PlanStatusChip() {
  const { planStatus, roles } = useAuth();
  if (!planStatus || !roles.some((r) => r.key === "owner" || r.key === "admin")) return null;
  return (
    <div className="px-4 pb-2">
      <Link href="/settings/plan" className="block truncate rounded-md border border-border/80 bg-muted/40 px-3 py-2 text-xs font-medium text-foreground hover:bg-muted">
        {planStatusChipLabel(planStatus)} · See plan
      </Link>
    </div>
  );
}
