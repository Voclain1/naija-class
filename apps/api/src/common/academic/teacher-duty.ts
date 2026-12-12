import type { PrismaClient } from "@school-kit/db";
import { ValidationError } from "@school-kit/types";

// The one lock-and-check every writer of a teaching duty must use.
//
// Staff RELEASE (removing the teacher role) locks the person's user row
// before it clears class-teacher arms and switches off assignments. A duty
// writer that only SELECTs the role grant can pass that check, wait while
// RELEASE commits, and then recreate an active duty for someone who is no
// longer a teacher. Locking the same user row first serialises the two:
// either the duty is written before RELEASE (and RELEASE then clears it),
// or RELEASE commits first and this check sees the grant is gone.
//
// Lock order is user row first, then the arm/assignment row, matching
// RELEASE. Deactivation/unset paths deliberately do not call this, so
// cleanup always works.
export async function lockAndAssertTeacher(
  db: PrismaClient,
  userId: string,
  field: "teacherId" | "classTeacherId",
): Promise<void> {
  const rows = await db.$queryRaw<Array<{ id: string; is_active: boolean }>>`
    SELECT id, is_active FROM users WHERE id::text = ${userId} FOR UPDATE`;
  const user = rows[0];
  if (!user) {
    throw new ValidationError(`${field} references a user that does not exist in this school.`, {
      issues: [{ path: field, code: "not_found", message: "user not found" }],
    });
  }
  if (!user.is_active) {
    throw new ValidationError(`${field} references an inactive user.`, {
      issues: [{ path: field, code: "inactive", message: "user is inactive" }],
    });
  }
  const grant = await db.userRole.findFirst({
    where: { userId, role: { key: "teacher" } },
    select: { userId: true },
  });
  if (!grant) {
    throw new ValidationError(`${field} user does not have the teacher role.`, {
      issues: [{ path: field, code: "not_a_teacher", message: "user is not a teacher" }],
    });
  }
}
