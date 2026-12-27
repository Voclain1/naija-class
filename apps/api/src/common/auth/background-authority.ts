import { UnrecoverableError } from "bullmq";

import { basePrisma, withTenant } from "@school-kit/db";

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
// not suspended, admin still a platform admin and active. Guardian/
// teacher/scan jobs and any stale session are refused unrecoverably —
// retrying cannot restore a session that has ended, and a later re-entry
// is a new session that must enqueue its own job.
//
// The admin/school booleans come from platform_support_resolve_session
// (SECURITY DEFINER), NOT from db.user/db.school reads inside withTenant:
// `users` is FORCE RLS by school_id and the platform admin's user row
// belongs to a different school, so a tenant-scoped user read returns
// null for every real support session and the job is refused while the
// banner still shows the session live (Win-Right, 2026-12-27). The
// session row itself IS tenant-visible (its school_id is the entered
// school), so its token_hash is read there and handed straight to the
// resolver; the hash is never logged or returned.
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
  const session = await withTenant(args.schoolId, (db) =>
    db.platformSupportSession.findFirst({
      where: {
        id: args.supportSessionId,
        schoolId: args.schoolId,
        platformAdminUserId: args.userId,
        scope: "SETUP",
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { tokenHash: true },
    }),
  );
  if (!session) throw refuse();
  const rows = await basePrisma.$queryRaw<
    Array<{
      support_session_id: string;
      school_id: string;
      platform_admin_user_id: string;
      scope: string;
      expires_at: Date;
      revoked_at: Date | null;
      is_platform_admin: boolean;
      user_is_active: boolean;
      school_suspended: boolean;
    }>
  >`SELECT * FROM platform_support_resolve_session(${session.tokenHash})`;
  const s = rows[0];
  const live =
    s !== undefined &&
    s.support_session_id === args.supportSessionId &&
    s.school_id === args.schoolId &&
    s.platform_admin_user_id === args.userId &&
    s.scope === "SETUP" &&
    s.revoked_at === null &&
    s.expires_at.getTime() > Date.now() &&
    s.is_platform_admin &&
    s.user_is_active &&
    !s.school_suspended;
  if (!live) throw refuse();
}
