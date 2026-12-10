import type { PrismaClient } from "@school-kit/db";

/**
 * Ends every way a person can still act as themselves: all session rows (web
 * and mobile), unused password-reset links and web-handoff tokens, and, for a
 * suspension, the phones registered for push. Runs inside the transaction of
 * the operation that needs it. The caller clears the Redis session cache for
 * the returned hashes AFTER commit.
 *
 * No refresh token exists in this system (sessions are single opaque tokens),
 * so deleting the rows IS refresh-token revocation.
 */
export async function revokeAllAccess(
  db: PrismaClient,
  userId: string,
  opts: { devices: boolean },
): Promise<{ tokenHashes: string[]; sessionsEnded: number }> {
  const sessions = await db.session.findMany({ where: { userId }, select: { tokenHash: true } });
  await db.session.deleteMany({ where: { userId } });
  const now = new Date();
  await db.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  await db.webHandoffToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: now } });
  if (opts.devices) await db.deviceToken.deleteMany({ where: { userId } });
  return { tokenHashes: sessions.map((s) => s.tokenHash), sessionsEnded: sessions.length };
}
