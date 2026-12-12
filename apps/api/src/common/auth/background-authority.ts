import { UnrecoverableError } from "bullmq";

import { assertUserActiveAndHasOneOf } from "./role-check";

// Background jobs that act on a named staff member's authority must
// revalidate that person at execution time: suspension/demotion revokes
// HTTP access immediately, and a queued job must not keep the old
// authority alive. Failure is unrecoverable on purpose — retrying would
// either fail again or, worse, succeed after a later reactivation under
// authority that was not in force when the job should have run.
export async function assertBackgroundAuthority(args: {
  schoolId: string;
  userId: string;
  allowedRoleKeys: readonly string[];
  jobLabel: string;
}): Promise<void> {
  try {
    await assertUserActiveAndHasOneOf(
      { sessionId: "background", schoolId: args.schoolId, userId: args.userId },
      args.allowedRoleKeys,
    );
  } catch {
    throw new UnrecoverableError(
      `AUTHORITY_REVOKED: ${args.jobLabel} initiator is no longer an active ${args.allowedRoleKeys.join("/")}; refusing to run.`,
    );
  }
}
