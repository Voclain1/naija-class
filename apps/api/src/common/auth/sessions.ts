import * as crypto from "node:crypto";

import { withTenant } from "@school-kit/db";
import { UnauthorizedError } from "@school-kit/types";

import { assertSchoolNotSuspended } from "./school-suspension";

// 30 days. Matches the value AuthService originally held inline; lifted
// here so login, signup, and invitation accept all use the same number
// without one being able to drift from the others. If this ever becomes
// user-configurable per school, it goes through a SchoolSettings row, not
// a constructor argument.
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

export interface CreateSessionContext {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface CreateSessionOptions {
  clientType?: "WEB" | "MOBILE";
  deviceId?: string;
  deviceName?: string;
  ttlMs?: number;
  /**
   * The user's access_version when their credential was proved (password
   * lookup, 2FA challenge issue, web-handoff burn). Suspension, sign-out-
   * everywhere, email change and password reset all bump it, so a login
   * that proved its credential BEFORE such a revocation cannot mint a
   * session that survives it, however the requests interleave.
   */
  expectedAccessVersion?: number;
}

// Mints a session row for {schoolId, userId} and returns the raw bearer
// token. We persist only the sha256 hash of the token; the raw bytes are
// returned to the caller and never stored.
//
// Goes through withTenant so the RLS policy on `sessions` (which joins
// through users.school_id) is satisfied.
//
// Originally a private method on AuthService. Lifted to common/auth/ when
// Slice 7's invitations.service.ts needed it without dragging the whole
// AuthService into its DI graph.
export async function createSession(
  schoolId: string,
  userId: string,
  ctx: CreateSessionContext,
  options: CreateSessionOptions = {},
): Promise<{ rawToken: string }> {
  await assertSchoolNotSuspended(schoolId);
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

  await withTenant(schoolId, async (db) => {
    // Serialise against revocation: staff operations lock the person's row
    // (lockPeople) before ending their sessions, so taking the same lock
    // here means either this session exists before the revocation (and is
    // ended by it) or the revocation has already committed and the checks
    // below refuse. Without it, a login in flight during a suspension
    // could mint a session that outlives it.
    const rows = await db.$queryRaw<Array<{ is_active: boolean; access_version: number }>>`
      SELECT is_active, access_version FROM users WHERE id = ${userId} FOR UPDATE
    `;
    const user = rows[0];
    if (!user || !user.is_active) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    if (options.expectedAccessVersion !== undefined && user.access_version !== options.expectedAccessVersion) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    await db.session.create({
      data: {
        userId,
        tokenHash,
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
        clientType: options.clientType ?? "WEB",
        deviceId: options.deviceId,
        deviceName: options.deviceName,
        expiresAt: new Date(Date.now() + (options.ttlMs ?? SESSION_TTL_MS)),
      },
    });
  });

  return { rawToken };
}
