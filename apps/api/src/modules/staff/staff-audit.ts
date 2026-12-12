import type { PrismaClient } from "@school-kit/db";

// Audit actions of Staff Management 2.0. Written inside the same transaction as
// the change they describe. Metadata is an allow-list: reasons, role keys, ids
// and counts. Never a password, a token, or an unredacted email or phone.
export const STAFF_AUDIT = {
  profileUpdate: "staff.profile-update",
  rolesChange: "staff.roles-change",
  suspend: "staff.suspend",
  reactivate: "staff.reactivate",
  sessionsRevoke: "staff.sessions-revoke",
  reauthFailed: "staff.reauth-failed",
} as const;

export const STAFF_ACTIVITY_LABELS: Record<string, string> = {
  [STAFF_AUDIT.profileUpdate]: "Profile updated",
  [STAFF_AUDIT.rolesChange]: "Roles changed",
  [STAFF_AUDIT.suspend]: "Account suspended",
  [STAFF_AUDIT.reactivate]: "Account reactivated",
  [STAFF_AUDIT.sessionsRevoke]: "Signed out of all devices",
  "teacher-profile.create": "Professional profile created",
  "teacher-profile.update": "Professional profile updated",
  "teacher-profile.delete": "Account deactivated (teacher profile removed)",
};

/** Metadata keys the activity API may show to a frontend. */
export const ACTIVITY_SUMMARY_KEYS = [
  "fieldsChanged",
  "emailChanged",
  "rolesAdded",
  "rolesRemoved",
  "rolesBefore",
  "rolesAfter",
  "sessionsEnded",
  "classTeacherArmsReleased",
  "teachingAssignmentsReleased",
  "emailBefore",
  "emailAfter",
  "changes",
] as const;

export interface AuditWrite {
  schoolId: string;
  actorId: string;
  action: string;
  targetId: string;
  ipAddress: string | null;
  reason?: string | null;
  idempotencyKey?: string | null;
  metadata?: Record<string, unknown>;
}

export async function writeStaffAudit(db: PrismaClient, w: AuditWrite): Promise<void> {
  await db.auditLog.create({
    data: {
      schoolId: w.schoolId,
      userId: w.actorId,
      action: w.action,
      entityType: "user",
      entityId: w.targetId,
      ipAddress: w.ipAddress,
      metadata: {
        ...(w.metadata ?? {}),
        ...(w.reason ? { reason: w.reason } : {}),
        ...(w.idempotencyKey ? { idempotencyKey: w.idempotencyKey } : {}),
      } as never,
    },
  });
}

/** The earlier outcome of a retried operation, if this key already succeeded. */
export async function findPriorByKey(
  db: PrismaClient,
  args: { schoolId: string; actorId: string; targetId: string; key: string },
): Promise<{ action: string; metadata: Record<string, unknown> } | null> {
  const row = await db.auditLog.findFirst({
    where: {
      schoolId: args.schoolId,
      entityType: "user",
      metadata: { path: ["idempotencyKey"], equals: args.key },
      // Same key from a different actor or against a different person is not a retry.
      OR: [{ userId: args.actorId, entityId: args.targetId }],
    },
    select: { action: true, metadata: true },
    orderBy: { createdAt: "desc" },
  });
  if (row) return { action: row.action, metadata: (row.metadata ?? {}) as Record<string, unknown> };
  // Distinguish "reused for something else" from "never used".
  const other = await db.auditLog.findFirst({
    where: { schoolId: args.schoolId, metadata: { path: ["idempotencyKey"], equals: args.key } },
    select: { id: true },
  });
  return other ? { action: "__OTHER__", metadata: {} } : null;
}
