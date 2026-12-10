import type { PrismaClient } from "@school-kit/db";
import { ForbiddenError, UnauthorizedError, ValidationError } from "@school-kit/types";

import {
  actorTier,
  coversAll,
  resolveRoleChange,
  roleChangeDenialError,
} from "./staff-authority";
import {
  PERSON_SELECT,
  lifecycleOf,
  loadRoleDefs,
  lockPeople,
  roleKeysOf,
  roleGrantsOf,
  toActor,
  toTarget,
  type PersonRow,
} from "./staff-store";

// Appointment roles (principal, head_teacher, inbox_officer,
// admission_officer) are also written by the Messaging and Admissions
// settings screens as full-set PUTs. Those screens must not be a second,
// weaker authority system: this helper is the one governed path they share
// with Staff Management. It runs entirely inside the caller's tenant
// transaction:
//
//   1. every current holder (including suspended/promoted people the
//      candidate lists hide) and every wanted person is row-locked, in id
//      order, together with the actor;
//   2. the actor is re-read under that lock and must still be an active
//      owner/admin;
//   3. wanted people must resolve in this school, be active staff, and
//      pass the caller's candidate rule;
//   4. only the diff is judged, through the same resolveRoleChange matrix
//      as /staff role changes (owner protection, admin-owner-only, self,
//      delegation ceiling). An unchanged holder is never re-judged, so an
//      owner who is principal does not block an admin editing teachers,
//      but omitting that owner is a removal and is denied;
//   5. grants require an ACTIVE lifecycle; removals from a suspended
//      holder are allowed (subject to the matrix) so the role cannot
//      resurrect on reactivation;
//   6. accessVersion is bumped once per changed person, so outstanding
//      staff previews go stale exactly as after a /staff role change.
//
// The caller writes its own audit rows for the returned changes, inside
// the same transaction.

export interface AppointmentRoleChange {
  userId: string;
  roleKey: string;
  action: "grant" | "remove";
  rolesBefore: string[];
  rolesAfter: string[];
}

export async function setAppointmentRoles(
  db: PrismaClient,
  args: {
    schoolId: string;
    actorId: string;
    /** role key -> the exact set of user ids who should hold it. */
    wanted: ReadonlyMap<string, ReadonlySet<string>>;
    /** Message for a wanted id that is not an eligible active candidate. */
    validationMessage: string;
    /** Extra candidate rule for wanted people (e.g. Admissions excludes owner/admin). */
    eligible?: (person: PersonRow, roleKeys: string[]) => boolean;
  },
): Promise<AppointmentRoleChange[]> {
  const roleKeys = [...args.wanted.keys()];
  const holderRows = await db.userRole.findMany({
    where: {
      user: { schoolId: args.schoolId, isPlatformAdmin: false },
      role: { key: { in: roleKeys }, OR: [{ schoolId: args.schoolId }, { schoolId: null, isSystem: true }] },
    },
    select: { userId: true, role: { select: { key: true } } },
  });
  const held = new Map<string, Set<string>>(roleKeys.map((k) => [k, new Set<string>()]));
  for (const row of holderRows) held.get(row.role.key)?.add(row.userId);

  const wantedIds = [...new Set([...args.wanted.values()].flatMap((ids) => [...ids]))];
  const holderIds = [...new Set(holderRows.map((r) => r.userId))];
  await lockPeople(db, [args.actorId, ...wantedIds, ...holderIds]);

  const people = await db.user.findMany({
    where: {
      id: { in: [...new Set([args.actorId, ...wantedIds, ...holderIds])] },
      schoolId: args.schoolId,
      isPlatformAdmin: false,
    },
    select: PERSON_SELECT,
  });
  const byId = new Map(people.map((p) => [p.id, p]));

  const actorRow = byId.get(args.actorId);
  if (!actorRow || !actorRow.isActive) {
    throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  }
  if (actorTier(roleKeysOf(actorRow)) === "NONE") {
    throw new ForbiddenError("This action requires one of the following roles: owner, admin.");
  }

  for (const id of wantedIds) {
    const person = byId.get(id);
    if (
      !person ||
      lifecycleOf(person) !== "ACTIVE" ||
      roleKeysOf(person).length === 0 ||
      (args.eligible && !args.eligible(person, roleKeysOf(person)))
    ) {
      throw new ValidationError(args.validationMessage);
    }
  }

  // Diff per person, across every role in the PUT, so the matrix sees the
  // whole change (and its delegation union) at once.
  const diffs = new Map<string, { add: string[]; remove: string[] }>();
  for (const key of roleKeys) {
    const want = args.wanted.get(key)!;
    const have = held.get(key)!;
    for (const id of want) {
      if (!have.has(id)) {
        const d = diffs.get(id) ?? { add: [], remove: [] };
        d.add.push(key);
        diffs.set(id, d);
      }
    }
    for (const id of have) {
      if (!want.has(id)) {
        const d = diffs.get(id) ?? { add: [], remove: [] };
        d.remove.push(key);
        diffs.set(id, d);
      }
    }
  }
  if (diffs.size === 0) return [];

  const defs = await loadRoleDefs(db);
  const actor = toActor(actorRow);
  const changes: AppointmentRoleChange[] = [];
  const roleRows = await db.role.findMany({
    where: { schoolId: null, isSystem: true, key: { in: roleKeys } },
    select: { id: true, key: true },
  });
  const roleIdOf = new Map(roleRows.map((r) => [r.key, r.id]));

  for (const userId of [...diffs.keys()].sort()) {
    const person = byId.get(userId);
    // A holder who no longer resolves in this school cannot be judged or
    // cleaned up here; their grant row is invisible under RLS anyway.
    if (!person) continue;
    const { add, remove } = diffs.get(userId)!;
    if (add.length > 0 && lifecycleOf(person) !== "ACTIVE") {
      throw new ValidationError(args.validationMessage);
    }
    const resolution = resolveRoleChange({
      actor,
      target: toTarget(person),
      add,
      remove,
      defs,
    });
    if (resolution.denial) throw roleChangeDenialError(resolution.denial);

    for (const key of resolution.added) {
      await db.userRole.createMany({
        data: [{ userId, roleId: roleIdOf.get(key)! }],
        skipDuplicates: true,
      });
    }
    const removals = roleGrantsOf(person).filter((role) => resolution.removed.includes(role.key));
    const denied = removals.filter((role) => !coversAll(actor.permissions, role.permissions));
    if (denied.length) throw roleChangeDenialError({
      code: "ROLE_NOT_DELEGABLE",
      message: "You can only remove roles whose permissions you hold yourself.",
      roleKeys: [...new Set(denied.map((role) => role.key))],
    });
    if (removals.length) {
      await db.userRole.deleteMany({ where: { userId, roleId: { in: removals.map((role) => role.id) } } });
    }
    await db.user.update({ where: { id: userId }, data: { accessVersion: { increment: 1 } } });

    const rolesBefore = [...roleKeysOf(person)].sort();
    const rolesAfter = [...resolution.resulting].sort();
    for (const key of resolution.added) {
      changes.push({ userId, roleKey: key, action: "grant", rolesBefore, rolesAfter });
    }
    for (const key of resolution.removed) {
      changes.push({ userId, roleKey: key, action: "remove", rolesBefore, rolesAfter });
    }
  }
  return changes;
}
