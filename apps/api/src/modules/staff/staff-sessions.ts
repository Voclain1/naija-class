import type { PrismaClient } from "@school-kit/db";

/**
 * Ends every way a person can still act as themselves: all live sessions
 * (web and mobile), unused password-reset links and web-handoff tokens,
 * and, for a suspension, the phones registered for push. Runs inside the
 * transaction of the operation that needs it. The caller clears the Redis
 * session cache for the returned hashes AFTER commit.
 *
 * No refresh token exists in this system (sessions are single opaque
 * tokens), so ending the rows IS refresh-token revocation.
 *
 * `tombstone` (suspension): live rows are stamped `revoked_at` instead of
 * deleted, so AuthGuard can answer USER_INACTIVE rather than telling a
 * deactivated person to sign in again. A tombstoned row never
 * authenticates again, including after reactivation. Other revocations
 * (sign-out-everywhere, email change) delete, because "sign in again" is
 * the truthful answer there. Already-tombstoned or expired rows are not
 * counted as ended.
 */
export async function revokeAllAccess(
  db: PrismaClient,
  userId: string,
  opts: { devices: boolean; tombstone?: boolean },
): Promise<{ tokenHashes: string[]; sessionsEnded: number }> {
  const live = { userId, revokedAt: null, expiresAt: { gt: new Date() } };
  const sessions = await db.session.findMany({ where: live, select: { tokenHash: true } });
  if (opts.tombstone) {
    await db.session.updateMany({ where: live, data: { revokedAt: new Date() } });
  } else {
    await db.session.deleteMany({ where: { userId } });
  }
  const now = new Date();
  await db.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  await db.webHandoffToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  if (opts.devices) await db.deviceToken.deleteMany({ where: { userId } });
  return { tokenHashes: sessions.map((s) => s.tokenHash), sessionsEnded: sessions.length };
}
