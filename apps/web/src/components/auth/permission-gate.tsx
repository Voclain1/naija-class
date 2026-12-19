"use client";

import { Loader2 } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { homeRouteForRoles } from "@/lib/auth/home-route";
import { useAuth } from "@/lib/auth/use-auth";

// Roles QA (2026-12-20): several admin-shell pages relied on the API alone
// to refuse a role that reached them by direct URL — the editable form,
// invite button or search shell still rendered, and only Save/load failed
// with a raw permission error. The API remains the authority; this gate is
// the honest front door: a role without access sees a plain explanation
// and a way back to its own home, and the page's data fetches never run
// (children are not mounted until access is confirmed).
export function AccessGate({
  allowed,
  title,
  explanation,
  actionHref,
  actionLabel,
  children,
}: {
  allowed: boolean;
  title: string;
  explanation: string;
  actionHref?: string;
  actionLabel?: string;
  children: ReactNode;
}) {
  const { status, roles } = useAuth();

  if (status === "loading") {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading…
      </div>
    );
  }

  if (!allowed) {
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
        <header className="flex flex-col gap-1">
          <h1 className="font-serif text-2xl font-medium tracking-tight text-foreground">{title}</h1>
          <p className="text-sm text-muted-foreground">{explanation}</p>
        </header>
        <div className="flex flex-wrap gap-4 text-sm">
          <Link href={homeRouteForRoles(roles)} className="font-medium text-primary underline underline-offset-4">
            Go to your home page
          </Link>
          {actionHref && actionLabel ? (
            <Link href={actionHref} className="font-medium text-primary underline underline-offset-4">
              {actionLabel}
            </Link>
          ) : null}
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
