import type { StaffOperationOutcomeDto, StaffOutcomeWarning } from "@school-kit/types";

const warningMessages: Record<StaffOutcomeWarning, string> = {
  SESSION_CACHE_NOT_CLEARED: "Session cache invalidation could not be confirmed.",
  NOTIFICATION_NOT_SENT: "The notification could not be sent.",
};

export function staffOutcomeWarnings(result: StaffOperationOutcomeDto): string[] {
  return (result.warnings ?? []).map((warning) => warningMessages[warning] ?? "The server reported a follow-up issue.");
}
