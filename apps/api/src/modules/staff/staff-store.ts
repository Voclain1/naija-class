import { Prisma, type PrismaClient } from "@school-kit/db";

import { adminEmailChangeEnabled } from "./staff-flags";
import {
  NotFoundError,
  PERMISSION_WILDCARD,
  STAFF_ROLE_KEYS,
  type EmploymentType,
  type StaffDetailDto,
  type StaffListItemDto,
  type StaffRoleDto,
} from "@school-kit/types";

import {
  classifyRole,
  deriveCapabilities,
  deriveLifecycle,
  unionPermissions,
  type PolicyActor,
  type PolicyTarget,
  type RoleDefinition,
} from "./staff-authority";

// Reads shared by the staff services. Everything takes the transaction client
// `db`, so a preview and its confirmation read through the same code under the
// same tenant GUC, and the authority policy always sees state read together.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RoleRow extends RoleDefinition {
  name: string;
  description: string | null;
}

export const PERSON_SELECT = {
  id: true,
  schoolId: true,
  email: true,
  phone: true,
  firstName: true,
  middleName: true,
  lastName: true,
  isActive: true,
  isPlatformAdmin: true,
  emailVerified: true,
  phoneVerified: true,
  lastLoginAt: true,
  photoUploadedAt: true,
  createdAt: true,
  department: true,
  jobTitle: true,
  employmentType: true,
  employmentStartDate: true,
  employmentStatus: true,
  employmentEndDate: true,
  employmentEndReason: true,
  suspendedAt: true,
  suspensionReason: true,
  archivedAt: true,
  accessVersion: true,
  roles: { select: { role: { select: { id: true, key: true, schoolId: true, isSystem: true, permissions: true } } } },
  teacherProfile: {
    select: { id: true, staffNumber: true, qualifications: true, specialty: true, nutNumber: true, joinedAt: true },
  },
} satisfies Prisma.UserSelect;

export type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;

export function isUuid(id: string): boolean {
  return UUID_RE.test(id);
}

/** Every system role, keyed. Roles carry no tenant data and have no RLS. */
export async function loadRoleDefs(db: PrismaClient): Promise<Map<string, RoleRow>> {
  const rows = await db.role.findMany({
    where: { schoolId: null, isSystem: true, key: { in: [...STAFF_ROLE_KEYS] } },
    select: { key: true, name: true, description: true, permissions: true },
  });
  return new Map(
    rows.map((r) => [
      r.key,
      {
        key: r.key,
        name: r.name,
        description: r.description,
        permissions: Array.isArray(r.permissions) ? r.permissions.filter((p): p is string => typeof p === "string") : [],
      },
    ]),
  );
}

export function roleGrantsOf(row: PersonRow) {
  return row.roles.map(({ role }) => role)
    .filter((role) => role.schoolId === row.schoolId || (role.schoolId === null && role.isSystem))
    .map((role) => ({
      id: role.id,
      key: role.key,
      permissions: Array.isArray(role.permissions) ? role.permissions.filter((p): p is string => typeof p === "string") : [],
    }));
}

export function roleKeysOf(row: PersonRow): string[] {
  return [...new Set(roleGrantsOf(row).map((role) => role.key))];
}

/** The signed-in staff member, as the policy needs them. Throws if inactive. */
export function toActor(row: PersonRow): PolicyActor {
  return { id: row.id, roleKeys: roleKeysOf(row), permissions: unionPermissions(roleGrantsOf(row)) };
}

export function toTarget(row: PersonRow): PolicyTarget {
  return { id: row.id, roleKeys: roleKeysOf(row), lifecycle: lifecycleOf(row) };
}

export function lifecycleOf(row: PersonRow) {
  return deriveLifecycle({ isActive: row.isActive, employmentStatus: row.employmentStatus, archivedAt: row.archivedAt });
}

/** Finds a person in this school, or null. Platform admins are never staff here. */
export async function findPerson(db: PrismaClient, id: string): Promise<PersonRow | null> {
  if (!isUuid(id)) return null;
  const row = await db.user.findUnique({ where: { id }, select: PERSON_SELECT });
  return row && !row.isPlatformAdmin ? row : null;
}

export async function requirePerson(db: PrismaClient, id: string): Promise<PersonRow> {
  const row = await findPerson(db, id);
  if (!row) throw new NotFoundError("Staff member not found.");
  return row;
}

/**
 * Row-locks the people an operation touches, in id order so two administrators
 * acting on each other cannot deadlock. The target is also what makes two
 * concurrent role changes on one person run one after the other.
 */
export async function lockPeople(db: PrismaClient, ids: string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  await db.$queryRaw`SELECT id FROM users WHERE id IN (${Prisma.join(sorted)}) ORDER BY id FOR UPDATE`;
}

export function toRoleDtos(keys: readonly string[], defs: ReadonlyMap<string, RoleRow>): StaffRoleDto[] {
  return keys
    .map((key) => ({ key, name: defs.get(key)?.name ?? key, kind: classifyRole(key) }))
    .sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.name.localeCompare(b.name));
}

function kindOrder(kind: StaffRoleDto["kind"]): number {
  return kind === "PROTECTED" ? 0 : kind === "BASE" ? 1 : 2;
}

export function displayName(row: { firstName: string; middleName: string | null; lastName: string }): string {
  return [row.firstName, row.middleName, row.lastName].filter(Boolean).join(" ");
}

export function dateOnly(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

export function toListItem(row: PersonRow, defs: ReadonlyMap<string, RoleRow>, currentUserId: string): StaffListItemDto {
  return {
    id: row.id,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    displayName: displayName(row),
    email: row.email,
    phone: row.phone,
    roles: toRoleDtos(roleKeysOf(row), defs),
    lifecycleState: lifecycleOf(row),
    department: row.department,
    jobTitle: row.jobTitle,
    employmentType: row.employmentType as EmploymentType | null,
    staffNumber: row.teacherProfile?.staffNumber ?? null,
    hasPhoto: row.photoUploadedAt !== null,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    isCurrentUser: row.id === currentUserId,
  };
}

export interface Responsibilities {
  classTeacherArms: Array<{ armId: string; armName: string; levelName: string }>;
  assignmentIds: string[];
}

export async function loadResponsibilities(db: PrismaClient, userId: string): Promise<Responsibilities> {
  const [arms, assignments] = await Promise.all([
    db.classArm.findMany({
      where: { classTeacherId: userId },
      select: { id: true, name: true, classLevel: { select: { name: true } } },
      orderBy: { name: "asc" },
    }),
    db.teacherAssignment.findMany({ where: { teacherId: userId, isActive: true }, select: { id: true }, orderBy: { id: "asc" } }),
  ]);
  return {
    classTeacherArms: arms.map((a) => ({ armId: a.id, armName: a.name, levelName: a.classLevel.name })),
    assignmentIds: assignments.map((a) => a.id),
  };
}

export async function countLiveSessions(db: PrismaClient, userId: string): Promise<number> {
  return db.session.count({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } } });
}

export async function buildDetail(
  db: PrismaClient,
  args: { person: PersonRow; actorRow: PersonRow; defs: ReadonlyMap<string, RoleRow> },
): Promise<StaffDetailDto> {
  const { person, actorRow, defs } = args;
  const [resp, sessions] = await Promise.all([loadResponsibilities(db, person.id), countLiveSessions(db, person.id)]);
  const perms = unionPermissions(roleGrantsOf(person));
  const caps = deriveCapabilities({ actor: toActor(actorRow), target: toTarget(person), defs, emailChangeEnabled: adminEmailChangeEnabled() });
  const profile = person.teacherProfile;
  return {
    ...toListItem(person, defs, actorRow.id),
    emailVerified: person.emailVerified,
    phoneVerified: person.phoneVerified,
    employment: {
      status: person.employmentStatus,
      type: person.employmentType as EmploymentType | null,
      startDate: dateOnly(person.employmentStartDate),
      endDate: dateOnly(person.employmentEndDate),
      endReason: person.employmentEndReason,
    },
    access: {
      isActive: person.isActive,
      suspendedAt: person.suspendedAt?.toISOString() ?? null,
      suspensionReason: person.suspensionReason,
      activeSessionCount: sessions,
      accessVersion: person.accessVersion,
    },
    effectivePermissions: perms.has(PERMISSION_WILDCARD) ? [PERMISSION_WILDCARD] : [...perms].sort(),
    professionalProfile: profile
      ? {
          profileId: profile.id,
          staffNumber: profile.staffNumber,
          qualifications: profile.qualifications,
          specialty: profile.specialty,
          nutNumber: profile.nutNumber,
          joinedAt: profile.joinedAt.toISOString(),
        }
      : null,
    academic: { classTeacherArms: resp.classTeacherArms, activeTeachingAssignmentCount: resp.assignmentIds.length },
    capabilities: caps,
  };
}
