"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import type { ReactNode } from "react";

import { useAuth } from "@/lib/auth/use-auth";

import { BrandLoadingScreen } from "../brand-loading-screen";

// Gate for the one-screen start (/onboarding). Three branches:
//
//   loading        → loading screen.
//   guest          → /signup (setup is only reachable after signup; a guest
//                    here hasn't created an account yet, not forgotten their
//                    password — sending them to /login would confuse).
//   ACTIVE school  → /dashboard (setup is done; the setup call is a card on
//                    the dashboard checklist, never a gate).
//   ONBOARDING     → the one screen, whatever step the old wizard left the
//                    school at. There are no steps to enforce any more.
export function RequireOnboarding({ children }: { children: ReactNode }) {
  const { status, school } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (status === "guest") {
      router.replace("/signup");
      return;
    }
    if (status === "authed" && school?.status === "ACTIVE") {
      router.replace("/dashboard");
    }
  }, [status, school, router]);

  if (status !== "authed") return <BrandLoadingScreen />;
  if (school?.status === "ACTIVE") return <BrandLoadingScreen />;

  return <>{children}</>;
}
