"use client";

// Bursary student credit (docs/modules/student-credit.md §6). The panel
// owns flag-off reachability: switch off + no entries renders a blocked
// notice with no forms; existing credit stays readable/refundable.
import { StudentCreditPanel } from "@/components/finance/student-credit-panel";
import { useAuth } from "@/lib/auth/use-auth";

export default function StudentCreditPage() {
  const { school, user } = useAuth();
  return <StudentCreditPanel key={`${school?.id}:${user?.id}`} />;
}
