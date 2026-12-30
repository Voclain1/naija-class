import { RequireOnboarding } from "@/components/auth/require-onboarding";
import { OneScreenStart } from "@/components/onboarding/one-screen-start";

// The one-screen start. The old 5-step wizard routes (/onboarding/1..5)
// redirect here, so bookmarks and schools parked mid-wizard land on the
// same single screen.
export default function OnboardingPage() {
  return (
    <RequireOnboarding>
      <OneScreenStart />
    </RequireOnboarding>
  );
}
