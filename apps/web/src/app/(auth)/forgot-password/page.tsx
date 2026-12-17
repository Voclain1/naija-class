import { Suspense } from "react";

import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";

// ForgotPasswordForm reads the prefilled `email` query parameter via
// useSearchParams (#631), which needs a Suspense boundary in the App
// Router — same pattern as the login page.
export default function ForgotPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ForgotPasswordForm />
    </Suspense>
  );
}
