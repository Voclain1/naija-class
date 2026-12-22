"use client";

import type { ReactNode } from "react";

import { RequireAuth } from "@/components/auth/require-auth";
import { HelpTopbar } from "@/components/help/help-topbar";

// /what-changed — deliberately outside both (admin) and (teacher), like
// /help: every signed-in member of staff should be able to read what
// changed, whatever their role, so it cannot live inside either
// role-scoped shell without excluding half its readers (the (admin) shell
// bounces teachers) or duplicating the page under both groups.
//
// Unlike /help/guide this page is NOT public. RequireAuth with no `roles`
// allows any signed-in user and sends a guest to sign-in (keeping this
// page as the destination to return to); middleware.ts is the edge half of
// the same gate and also sets X-Robots-Tag: noindex for this path.
// HelpTopbar is reused because it is already the role-agnostic topbar:
// its Back button returns each reader to their own home page.
export default function WhatChangedLayout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <div className="flex min-h-screen flex-col bg-background">
        <HelpTopbar />
        <main className="flex-1 p-4 sm:p-6">{children}</main>
      </div>
    </RequireAuth>
  );
}
