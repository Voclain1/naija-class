import type { PrismaClient } from "@school-kit/db";
import type { PresenceReadIdentity } from "@school-kit/types";

interface Holder {
  holderId: string;
  holderKind: string;
  schoolDay: string;
}

const identityKey = (row: Holder) => `${row.holderKind}:${row.holderId}:${row.schoolDay}`;
export const noIdentity = (): PresenceReadIdentity => ({ displayName: null, classLevel: null, classArm: null, staffRoles: [] });

/** Call only inside an already authorized attendance read/export transaction. */
export async function attendanceIdentities(db: PrismaClient, schoolId: string, holders: Holder[]) {
  const keys = [...new Map(holders.map(({ holderId, holderKind, schoolDay }) => {
    const key = { holderId, holderKind, schoolDay };
    return [identityKey(key), key] as const;
  })).values()];
  if (!keys.length) return () => noIdentity();
  const rows = await db.$queryRaw<(Holder & PresenceReadIdentity)[]>`
    SELECT k."holderId", k."holderKind", k."schoolDay",
      CASE WHEN s.id IS NOT NULL THEN concat_ws(' ', s.first_name, s.last_name)
           WHEN u.id IS NOT NULL THEN concat_ws(' ', u.first_name, u.last_name) END AS "displayName",
      enrollment."classArm", enrollment."classLevel",
      coalesce(roles.items, '[]'::jsonb) AS "staffRoles"
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS k("holderId" text, "holderKind" text, "schoolDay" text)
    LEFT JOIN students s ON k."holderKind" = 'STUDENT' AND s.school_id = ${schoolId} AND s.id = k."holderId"
    LEFT JOIN users u ON k."holderKind" = 'STAFF' AND u.school_id = ${schoolId} AND u.id = k."holderId"
    LEFT JOIN LATERAL (
      SELECT jsonb_build_object('id', a.id, 'name', a.name) AS "classArm",
             jsonb_build_object('id', l.id, 'name', l.name) AS "classLevel"
      FROM enrollments e
      JOIN terms t ON t.id = e.term_id AND t.school_id = e.school_id
      JOIN class_arms a ON a.id = e.class_arm_id AND a.school_id = e.school_id
      JOIN class_levels l ON l.id = a.class_level_id AND l.school_id = a.school_id
      WHERE e.school_id = ${schoolId} AND e.student_id = s.id AND k."schoolDay"::date BETWEEN t.start_date AND t.end_date
      ORDER BY t.start_date DESC, t.id, e.id
      LIMIT 1
    ) enrollment ON true
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY r.name, r.id) AS items
      FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = u.id AND (r.school_id IS NULL OR r.school_id = ${schoolId})
    ) roles ON true
  `;
  const identities = new Map(rows.map(({ holderId, holderKind, schoolDay, ...person }) => [
    identityKey({ holderId, holderKind, schoolDay }), person,
  ]));
  return (holder: Holder) => identities.get(identityKey(holder)) ?? noIdentity();
}

export async function eventActors(db: PrismaClient, schoolId: string, actorIds: string[]) {
  const unique = [...new Set(actorIds)];
  if (!unique.length) return new Map<string, string>();
  const staff = await db.user.findMany({
    where: { schoolId, id: { in: unique } },
    select: { id: true, firstName: true, lastName: true },
  });
  return new Map(staff.map((user) => [user.id, `${user.firstName} ${user.lastName}`]));
}
