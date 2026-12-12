import type { PrismaClient } from "@school-kit/db";
import { UnrecoverableError } from "bullmq";

export function backgroundTeachingDenied(): never {
  throw new UnrecoverableError("AUTHORITY_REVOKED: this job is outside the initiator's current teaching scope.");
}

interface TeachingTarget {
  schoolId: string;
  userId: string;
  studentId: string;
  classArmId: string;
  termId?: string;
  subjectId?: string;
}

/** Runs inside the job's tenant transaction, before reading prompt inputs. */
export async function assertBackgroundTeachingScope(db: PrismaClient, target: TeachingTarget): Promise<void> {
  const { schoolId, userId, studentId, classArmId, termId, subjectId } = target;
  const actor = await db.user.findFirst({
    where: { id: userId, schoolId, isActive: true },
    select: { roles: { select: { role: { select: { key: true, schoolId: true, isSystem: true } } } } },
  });
  const roles = actor?.roles
    .map(({ role }) => role)
    .filter((role) => role.schoolId === schoolId || (role.schoolId === null && role.isSystem))
    .map((role) => role.key) ?? [];
  if (roles.includes("owner") || roles.includes("admin")) return;
  if (!roles.includes("teacher")) backgroundTeachingDenied();

  const enrollment = await db.enrollment.findFirst({
    where: {
      schoolId, studentId, classArmId, status: "ENROLLED",
      ...(termId ? { termId } : { term: { isCurrent: true } }),
      classArm: { isActive: true, ...(subjectId ? {} : { classTeacherId: userId }) },
    },
    select: { academicYearId: true, termId: true },
  });
  if (!enrollment) backgroundTeachingDenied();
  if (!subjectId) return;

  const assignment = await db.teacherAssignment.findFirst({
    where: {
      schoolId, teacherId: userId, classArmId, subjectId, isActive: true,
      academicYearId: enrollment.academicYearId,
      OR: [{ termId: null }, { termId: enrollment.termId }],
    },
    select: { id: true },
  });
  if (!assignment) backgroundTeachingDenied();
}
