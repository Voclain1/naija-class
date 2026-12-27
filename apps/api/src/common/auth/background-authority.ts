import { UnrecoverableError } from "bullmq";

import { withTenant } from "@school-kit/db";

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

// Import validate/commit authority. Owner/admin initiators revalidate as
// above. A support (guided-setup) initiator is not a tenant member, so the
// queued job instead carries the support session id and the worker
// re-reads that session at execution time: STUDENTS jobs only, same
// school, same platform admin, scope SETUP, unexpired, unrevoked, school
// not suspended, admin still active. Guardian/teacher/scan jobs and any
// stale session are refused unrecoverably — retrying cannot restore a
// session that has ended, and a later re-entry is a new session that must
// enqueue its own job.
export async function assertImportBackgroundAuthority(args: {
  schoolId: string;
  userId: string;
  jobLabel: string;
  importType: string;
  supportSessionId?: string;
}): Promise<void> {
  if (!args.supportSessionId) {
    return assertBackgroundAuthority({
      schoolId: args.schoolId,
      userId: args.userId,
      allowedRoleKeys: ["owner", "admin"],
      jobLabel: args.jobLabel,
    });
  }
  const refuse = () =>
    new UnrecoverableError(
      `AUTHORITY_REVOKED: ${args.jobLabel} support session is no longer active for this school; refusing to run.`,
    );
  if (args.importType !== "STUDENTS") throw refuse();
  const live = await withTenant(args.schoolId, async (db) => {
    const session = await db.platformSupportSession.findFirst({
      where: {
        id: args.supportSessionId,
        schoolId: args.schoolId,
        platformAdminUserId: args.userId,
        scope: "SETUP",
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    if (!session) return false;
    const [school, user] = await Promise.all([
      db.school.findUnique({
        where: { id: args.schoolId },
        select: { suspendedAt: true },
      }),
      db.user.findUnique({
        where: { id: args.userId },
        select: { isActive: true },
      }),
    ]);
    return !school?.suspendedAt && user?.isActive === true;
  });
  if (!live) throw refuse();
}
