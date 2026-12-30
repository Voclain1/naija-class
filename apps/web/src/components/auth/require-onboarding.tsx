"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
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
//
// The ACTIVE redirect only fires for a school that was already ACTIVE when
// this gate first saw it. Completing the one-screen start flips the school
// to ACTIVE in auth state (setSchool) a tick before the form navigates to
// /students/intake; redirecting on that transition races the form's own
// navigation and wins, landing the owner on /dashboard instead of adding
// students (phase-0 e2e timeout, 2026-12-30). A school that becomes ACTIVE
// while sitting on this screen is mid-completion — let the form navigate.
export function RequireOnboarding({ children }: { children: ReactNode }) {
  const { status, school } = useAuth();
  const router = useRouter();
  // null until the first authed render; then whether the school arrived
  // already ACTIVE (true) or was still ONBOARDING (false).
  const arrivedActiveRef = useRef<boolean | null>(null);
  if (status === "authed" && school && arrivedActiveRef.current === null) {
    arrivedActiveRef.current = school?.status === "ACTIVE";
  }
  const arrivedActive = arrivedActiveRef.current === true;

  useEffect(() => {
    if (status === "guest") {
      router.replace("/signup");
      return;
    }
    if (status === "authed" && arrivedActive) {
      router.replace("/dashboard");
    }
  }, [status, arrivedActive, router]);

  if (status !== "authed") return <BrandLoadingScreen />;
  if (arrivedActive) return <BrandLoadingScreen />;

  return <>{children}</>;
}
