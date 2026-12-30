import { redirect } from "next/navigation";

// The 5-step wizard is gone (2026-12-30): setup is one screen now.
// Old links and schools parked mid-wizard land there instead.
export default function OnboardingStep2Page() {
  redirect("/onboarding");
}
