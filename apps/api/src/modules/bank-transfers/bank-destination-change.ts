import { withTenant, type PrismaClient } from "@school-kit/db";
import { ForbiddenError } from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import * as password from "../../common/auth/password.js";

// The ONE place that decides what happens when a school changes where parents
// are told to pay (issue #577, release hardening). Both writers of the school's
// bank columns call it — PATCH /schools/me and PUT /finance/bank-transfer/
// settings — and bank-destination-writers.spec.ts fails if a third appears.
//
// Why this matters: a swapped account number redirects every parent's money,
// quietly, and the only thing a thief needs is one hijacked session. So:
//   1. a CHANGE needs the signed-in user's password again;
//   2. every checkout a parent was already handed is SUPERSEDED, so the old
//      account is never shown again and a claim against it must say so;
//   3. the audit row records old → new and how many checkouts were superseded.

export interface DestinationColumns {
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
}

/** True when any of the three destination columns would end up different. */
export function destinationDiffers(before: DestinationColumns, next: DestinationColumns): boolean {
  const norm = (v: string | null) => (v ?? "").trim();
  return (
    norm(before.bankName) !== norm(next.bankName) ||
    norm(before.bankAccountName) !== norm(next.bankAccountName) ||
    norm(before.bankAccountNumber) !== norm(next.bankAccountNumber)
  );
}

/**
 * Re-asks for the password. 403, not 401: the web client's global handler sends
 * every 401 to the sign-in page, which is wrong for "you are signed in, prove it".
 */
export async function assertReauthenticated(authCtx: AuthContext, currentPassword: string | undefined): Promise<void> {
  const fail = (): never => {
    throw new ForbiddenError(
      "REAUTHENTICATION_REQUIRED",
      "Enter your current password to change where parents are told to pay.",
    );
  };
  if (!currentPassword) return fail();
  const user = await withTenant(authCtx.schoolId, (db) =>
    db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true, isActive: true } }),
  );
  if (!user?.isActive || !user.passwordHash) return fail();
  const ok = await password.verifyPassword(user.passwordHash, currentPassword).catch(() => false);
  if (!ok) fail();
}

/**
 * Marks every unexpired, not-yet-superseded checkout of the school superseded
 * and writes the audit row. Runs inside the caller's transaction.
 */
export async function supersedeOpenCheckouts(
  db: PrismaClient,
  args: { schoolId: string; userId: string; ipAddress: string | null; via: string },
): Promise<number> {
  const result = await db.bankTransferCheckout.updateMany({
    where: { schoolId: args.schoolId, supersededAt: null, expiresAt: { gt: new Date() } },
    data: { supersededAt: new Date() },
  });
  if (result.count > 0) {
    await db.auditLog.create({
      data: {
        schoolId: args.schoolId,
        userId: args.userId,
        action: "bank-transfer.checkouts.superseded",
        entityType: "school",
        entityId: args.schoolId,
        ipAddress: args.ipAddress,
        metadata: { count: result.count, via: args.via },
      },
    });
  }
  return result.count;
}
