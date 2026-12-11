import { ForbiddenError } from "@school-kit/types";
import { withTenant } from "@school-kit/db";

import * as password from "../../common/auth/password";
import type { AuthContext } from "../../common/auth/auth-context";

/** Re-checks the signed-in person's password. Throws 403 REAUTHENTICATION_REQUIRED. */
export async function assertReauthenticated(authCtx: AuthContext, currentPassword: string | undefined): Promise<void> {
  const fail = (): never => {
    throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Enter your current password to confirm this change.");
  };
  if (!currentPassword) return fail();
  const user = await withTenant(authCtx.schoolId, (db) =>
    db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true, isActive: true } }),
  );
  if (!user?.isActive || !user.passwordHash) return fail();
  const ok = await password.verifyPassword(user.passwordHash, currentPassword).catch(() => false);
  if (!ok) fail();
}
