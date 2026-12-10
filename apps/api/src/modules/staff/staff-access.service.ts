import { Inject, Injectable, Logger } from "@nestjs/common";
import type Redis from "ioredis";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  roleChangeBodySchema,
  type ConfirmReactivateInput,
  type ConfirmRoleChangeInput,
  type ConfirmSuspendInput,
  type RevokeSessionsInput,
  type RoleChangeBody,
  type StaffBlockerDto,
  type StaffOperation,
  type StaffOperationOutcomeDto,
  type StaffOperationPreviewDto,
  type StaffRequiredDecisionDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { revokeUserSessionCache, SESSION_CACHE_TTL_SECONDS } from "../../common/auth/session-cache.js";
import {
  STAFF_POLICY_VERSION,
  classifyRole,
  coversAll,
  holds,
  lifecycleDenial,
  manageDenial,
  manageMessage,
  resolveRoleChange,
  roleChangeDenialError,
  unionPermissions,
  type PolicyActor,
  type PolicyTarget,
} from "./staff-authority";
import { STAFF_AUDIT, findPriorByKey, writeStaffAudit } from "./staff-audit";
import { STAFF_PREVIEW_TTL_MS, digestOf, signPreview, verifyPreview } from "./staff-preview-token";
import { revokeAllAccess } from "./staff-sessions";
import { StaffReauthLimiter } from "./staff-reauth-limiter";
import { reauthenticate, requireActor, type StaffRequestContext } from "./staff.service";
import {
  buildDetail,
  countLiveSessions,
  isUuid,
  loadResponsibilities,
  loadRoleDefs,
  lockPeople,
  requirePerson,
  roleKeysOf,
  roleGrantsOf,
  toActor,
  toTarget,
  type PersonRow,
  type Responsibilities,
  type RoleRow,
} from "./staff-store";

const STAFF_ROLES = ["owner", "admin"] as const;
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

interface Loaded {
  actorRow: PersonRow;
  actor: PolicyActor;
  person: PersonRow;
  target: PolicyTarget;
  defs: Map<string, RoleRow>;
  resp: Responsibilities;
}

@Injectable()
export class StaffAccessService {
  private readonly logger = new Logger(StaffAccessService.name);

  constructor(
    @Inject(REDIS_AUTH_CLIENT) private readonly redis: Redis,
    private readonly reauth: StaffReauthLimiter,
  ) {}

  // =========================================================================
  // Role changes
  // =========================================================================

  async previewRoleChange(authCtx: AuthContext, id: string, body: RoleChangeBody): Promise<StaffOperationPreviewDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    const parsed = roleChangeBodySchema.parse(body);
    return withTenant(authCtx.schoolId, async (db) => {
      const l = await this.load(db, authCtx, id);
      const plan = this.planRoles(l, parsed);
      return this.rolePreview(authCtx, l, parsed, plan);
    });
  }

  async confirmRoleChange(
    authCtx: AuthContext,
    id: string,
    input: ConfirmRoleChangeInput,
    reqCtx: StaffRequestContext,
    idempotencyKey: string | null,
  ): Promise<StaffOperationOutcomeDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    const body = roleChangeBodySchema.parse({
      addRoleKeys: input.addRoleKeys,
      removeRoleKeys: input.removeRoleKeys,
      responsibilityDecision: input.responsibilityDecision,
    });
    assertKey(idempotencyKey);

    // Adding admin is the one grant that can reach everything: re-check the
    // administrator's own password. Needed whenever the plan says so; decided
    // from the request alone so the check happens before any locks are held.
    if (body.addRoleKeys.includes("admin")) await reauthenticate(authCtx, input.currentPassword, this.reauth);

    const out = await withTenant(authCtx.schoolId, async (db) => {
      await lockIdempotencyKey(db, authCtx.schoolId, idempotencyKey);
      const l = await this.load(db, authCtx, id, true);
      const inputDigest = digestOf({ op: "CHANGE_ROLES", body, reason: input.reason ?? null });
      const replay = await this.replay(db, authCtx, l, id, idempotencyKey, "CHANGE_ROLES", inputDigest);
      if (replay) return { replayed: true as const, ...replay, detail: await buildDetail(db, { person: l.person, actorRow: l.actorRow, defs: l.defs }) };

      const plan = this.planRoles(l, body);
      const preview = this.rolePreview(authCtx, l, body, plan);
      this.checkProof(input.previewToken, this.roleDigest(authCtx, l, body));
      if (!preview.canConfirm) {
        throw new ConflictError("BLOCKED", "This change cannot go ahead yet.", {
          blockers: preview.blockers,
          requiredDecisions: preview.requiredDecisions,
        });
      }
      if (preview.requiresReason && !input.reason) {
        throw new ValidationError("REASON_REQUIRED", "Give a reason for this change.");
      }

      const roleRows = await db.role.findMany({
        where: { schoolId: null, isSystem: true, key: { in: plan.added } },
        select: { id: true, key: true },
      });
      const idOf = new Map(roleRows.map((r) => [r.key, r.id]));
      if (plan.removed.length) {
        await db.userRole.deleteMany({ where: { userId: id, roleId: { in: roleGrantsOf(l.person).filter((role) => plan.removed.includes(role.key)).map((role) => role.id) } } });
      }
      if (plan.added.length) {
        await db.userRole.createMany({ data: plan.added.map((k) => ({ userId: id, roleId: idOf.get(k)! })), skipDuplicates: true });
      }

      let releasedArmIds: string[] = [];
      let releasedAssignmentIds: string[] = [];
      if (body.responsibilityDecision === "RELEASE" && plan.removed.includes("teacher")) {
        // Released, never deleted: the arm keeps no class teacher, and the
        // teaching assignments stay on record, switched off. Marks, results and
        // attendance entered under them are untouched. RETURNING makes the
        // counts and the audited ids the rows actually changed, not an
        // earlier snapshot. The user row is already locked (load(..., true)),
        // so no duty writer can recreate a duty behind this release: the
        // academic writers take the same lock first (teacher-duty.ts).
        releasedArmIds = (
          await db.$queryRaw<Array<{ id: string }>>`
            UPDATE class_arms SET class_teacher_id = NULL
            WHERE class_teacher_id = ${id} RETURNING id`
        ).map((r) => r.id);
        releasedAssignmentIds = (
          await db.$queryRaw<Array<{ id: string }>>`
            UPDATE teacher_assignments SET is_active = false
            WHERE teacher_id = ${id} AND is_active = true RETURNING id`
        ).map((r) => r.id);
        // Academic audit events for the duties themselves, so an arm's or
        // assignment's history shows why it changed, not only the staff row.
        for (const armId of releasedArmIds) {
          await db.auditLog.create({
            data: {
              schoolId: authCtx.schoolId,
              userId: authCtx.userId,
              action: "class-arm.update",
              entityType: "class_arm",
              entityId: armId,
              ipAddress: reqCtx.ipAddress,
              metadata: { changed: ["classTeacher"], source: "staff.roles-change", teacherId: id },
            },
          });
        }
        for (const assignmentId of releasedAssignmentIds) {
          await db.auditLog.create({
            data: {
              schoolId: authCtx.schoolId,
              userId: authCtx.userId,
              action: "teacher-assignment.update",
              entityType: "teacher_assignment",
              entityId: assignmentId,
              ipAddress: reqCtx.ipAddress,
              metadata: { previousIsActive: true, changed: ["isActive"], source: "staff.roles-change", teacherId: id },
            },
          });
        }
      }
      const armsReleased = releasedArmIds.length;
      const assignmentsReleased = releasedAssignmentIds.length;

      await this.assertOwnerRemains(db);
      await db.user.update({ where: { id }, data: { accessVersion: { increment: 1 } } });

      const effects = {
        rolesAdded: plan.added,
        rolesRemoved: plan.removed,
        classTeacherArmsReleased: armsReleased,
        teachingAssignmentsReleased: assignmentsReleased,
      };
      await writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.rolesChange,
        targetId: id,
        ipAddress: reqCtx.ipAddress,
        reason: input.reason ?? null,
        idempotencyKey,
        metadata: {
          operation: "CHANGE_ROLES",
          inputDigest,
          rolesBefore: roleKeysOf(l.person).sort(),
          rolesAfter: [...plan.resulting].sort(),
          ...effects,
          releasedArmIds,
          releasedAssignmentIds,
        },
      });

      const fresh = await requirePerson(db, id);
      return { replayed: false as const, effects, detail: await buildDetail(db, { person: fresh, actorRow: l.actorRow, defs: l.defs }) };
    });

    return {
      operation: "CHANGE_ROLES",
      staff: out.detail,
      replayed: out.replayed,
      warnings: [],
      effects: {
        sessionsEnded: 0,
        rolesAdded: out.effects.rolesAdded,
        rolesRemoved: out.effects.rolesRemoved,
        classTeacherArmsReleased: out.effects.classTeacherArmsReleased,
        teachingAssignmentsReleased: out.effects.teachingAssignmentsReleased,
        fieldsChanged: [],
      },
    };
  }

  // =========================================================================
  // Suspend
  // =========================================================================

  async previewSuspend(authCtx: AuthContext, id: string): Promise<StaffOperationPreviewDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const l = await this.load(db, authCtx, id);
      this.assertLifecycle(l, "SUSPEND");
      return this.lifecyclePreview(db, authCtx, l, "SUSPEND");
    });
  }

  async confirmSuspend(
    authCtx: AuthContext,
    id: string,
    input: Omit<ConfirmSuspendInput, "previewToken"> & { previewToken?: string },
    reqCtx: StaffRequestContext,
    idempotencyKey: string | null,
    options: { legacySource?: string; legacyProfile?: { id: string; staffNumber: string | null } } = {},
  ): Promise<StaffOperationOutcomeDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    assertKey(idempotencyKey);
    // The legacy DELETE has no preview step, so it carries no proof token; it
    // keeps everything else: reason, password, authority, last-owner guard.
    await reauthenticate(authCtx, input.currentPassword, this.reauth);

    const out = await withTenant(authCtx.schoolId, async (db) => {
      await lockIdempotencyKey(db, authCtx.schoolId, idempotencyKey);
      const l = await this.load(db, authCtx, id, true);
      const inputDigest = digestOf({ op: "SUSPEND", reason: input.reason });
      const replay = await this.replay(db, authCtx, l, id, idempotencyKey, "SUSPEND", inputDigest);
      if (replay) return { replayed: true as const, tokenHashes: [] as string[], sessionsEnded: replay.sessionsEnded, detail: await buildDetail(db, { person: l.person, actorRow: l.actorRow, defs: l.defs }) };

      this.assertLifecycle(l, "SUSPEND");
      const preview = await this.lifecyclePreview(db, authCtx, l, "SUSPEND");
      if (!options.legacySource) this.checkProof(input.previewToken as string, this.lifecycleDigest(authCtx, l, "SUSPEND"));
      void preview;

      await this.assertNotLastOwner(db, id);
      await db.user.update({
        where: { id },
        data: { isActive: false, suspendedAt: new Date(), suspensionReason: input.reason, accessVersion: { increment: 1 } },
      });
      // Immediate: the sessions end in the same transaction as the
      // suspension, tombstoned so the person is told their account is no
      // longer active, not to sign in again.
      const ended = await revokeAllAccess(db, id, { devices: true, tombstone: true });

      await writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.suspend,
        targetId: id,
        ipAddress: reqCtx.ipAddress,
        reason: input.reason,
        idempotencyKey,
        metadata: { operation: "SUSPEND", inputDigest, sessionsEnded: ended.sessionsEnded, ...(options.legacySource ? { source: options.legacySource } : {}) },
      });
      if (options.legacyProfile) {
        // The legacy route's own audit row, in the SAME transaction: a
        // committed suspension can never lose it, and a retry after
        // success cannot duplicate it.
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: "teacher-profile.delete",
            entityType: "teacher_profile",
            entityId: options.legacyProfile.id,
            ipAddress: reqCtx.ipAddress,
            metadata: {
              profileUserId: id,
              staffNumber: options.legacyProfile.staffNumber,
              softDeleted: true, // user suspended; profile row preserved
              deprecated: true,
            },
          },
        });
      }
      const fresh = await requirePerson(db, id);
      return { replayed: false as const, tokenHashes: ended.tokenHashes, sessionsEnded: ended.sessionsEnded, detail: await buildDetail(db, { person: fresh, actorRow: l.actorRow, defs: l.defs }) };
    });

    // Also on a replay: if the first attempt could not clear the cache, this one can.
    const cleared = await this.forgetCached(id, out.tokenHashes);
    return this.outcome("SUSPEND", out.detail, out.replayed, { sessionsEnded: out.sessionsEnded }, cleared ? [] : ["SESSION_CACHE_NOT_CLEARED"]);
  }

  // =========================================================================
  // Reactivate
  // =========================================================================

  async previewReactivate(authCtx: AuthContext, id: string): Promise<StaffOperationPreviewDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const l = await this.load(db, authCtx, id);
      this.assertLifecycle(l, "REACTIVATE");
      return this.lifecyclePreview(db, authCtx, l, "REACTIVATE");
    });
  }

  async confirmReactivate(
    authCtx: AuthContext,
    id: string,
    input: ConfirmReactivateInput,
    reqCtx: StaffRequestContext,
    idempotencyKey: string | null,
  ): Promise<StaffOperationOutcomeDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    assertKey(idempotencyKey);

    const out = await withTenant(authCtx.schoolId, async (db) => {
      await lockIdempotencyKey(db, authCtx.schoolId, idempotencyKey);
      const l = await this.load(db, authCtx, id, true);
      const inputDigest = digestOf({ op: "REACTIVATE", reason: input.reason ?? null });
      const replay = await this.replay(db, authCtx, l, id, idempotencyKey, "REACTIVATE", inputDigest);
      if (replay) return { replayed: true as const, detail: await buildDetail(db, { person: l.person, actorRow: l.actorRow, defs: l.defs }) };

      this.assertLifecycle(l, "REACTIVATE");
      const preview = await this.lifecyclePreview(db, authCtx, l, "REACTIVATE");
      this.checkProof(input.previewToken, this.lifecycleDigest(authCtx, l, "REACTIVATE"));
      if (!preview.canConfirm) {
        throw new ConflictError("BLOCKED", "This person cannot be reactivated yet.", { blockers: preview.blockers });
      }

      // Reactivation restores the ability to sign in, nothing else: no session
      // comes back, and responsibilities released earlier are not restored.
      await db.user.update({
        where: { id },
        data: { isActive: true, suspendedAt: null, suspensionReason: null, accessVersion: { increment: 1 } },
      });
      await writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.reactivate,
        targetId: id,
        ipAddress: reqCtx.ipAddress,
        reason: input.reason ?? null,
        idempotencyKey,
        metadata: { operation: "REACTIVATE", inputDigest, rolesAfter: roleKeysOf(l.person).sort() },
      });
      const fresh = await requirePerson(db, id);
      return { replayed: false as const, detail: await buildDetail(db, { person: fresh, actorRow: l.actorRow, defs: l.defs }) };
    });
    return this.outcome("REACTIVATE", out.detail, out.replayed, {});
  }

  // =========================================================================
  // Revoke sessions (sign out everywhere), no preview: reversible by signing in
  // =========================================================================

  async revokeSessions(
    authCtx: AuthContext,
    id: string,
    input: RevokeSessionsInput,
    reqCtx: StaffRequestContext,
    idempotencyKey: string | null = null,
  ): Promise<StaffOperationOutcomeDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    assertKey(idempotencyKey);
    const out = await withTenant(authCtx.schoolId, async (db) => {
      await lockIdempotencyKey(db, authCtx.schoolId, idempotencyKey);
      const l = await this.load(db, authCtx, id, true);
      if (!holds(l.actor.permissions, "user.update") || !holds(l.actor.permissions, "user.read")) {
        throw new ForbiddenError("This action requires the following permission(s): user.update.");
      }
      const denial = manageDenial(l.actor, l.target);
      if (denial) throw new ForbiddenError(denial, manageMessage(denial), { code: denial });
      const inputDigest = digestOf({ op: "REVOKE_SESSIONS", reason: input.reason });
      const replay = await this.replay(db, authCtx, l, id, idempotencyKey, "REVOKE_SESSIONS", inputDigest);
      if (replay) {
        // A retry must not sign out sessions created after the first call.
        return { replayed: true as const, tokenHashes: [] as string[], sessionsEnded: replay.sessionsEnded, detail: await buildDetail(db, { person: l.person, actorRow: l.actorRow, defs: l.defs }) };
      }
      const ended = await revokeAllAccess(db, id, { devices: false });
      // Bump the credential epoch so a login proved before this revocation
      // cannot mint a session that survives it.
      await db.user.update({ where: { id }, data: { accessVersion: { increment: 1 } } });
      await writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.sessionsRevoke,
        targetId: id,
        ipAddress: reqCtx.ipAddress,
        reason: input.reason,
        idempotencyKey,
        metadata: { operation: "REVOKE_SESSIONS", inputDigest, sessionsEnded: ended.sessionsEnded },
      });
      return { replayed: false as const, tokenHashes: ended.tokenHashes, sessionsEnded: ended.sessionsEnded, detail: await buildDetail(db, { person: await requirePerson(db, id), actorRow: l.actorRow, defs: l.defs }) };
    });
    const cleared = await this.forgetCached(id, out.tokenHashes);
    return this.outcome("REVOKE_SESSIONS", out.detail, out.replayed, { sessionsEnded: out.sessionsEnded }, cleared ? [] : ["SESSION_CACHE_NOT_CLEARED"]);
  }

  // =========================================================================
  // internals
  // =========================================================================

  private async load(db: PrismaClient, authCtx: AuthContext, id: string, lock = false): Promise<Loaded> {
    if (!isUuid(id)) throw new NotFoundError("Staff member not found.");
    if (lock) await lockPeople(db, [authCtx.userId, id]);
    const defs = await loadRoleDefs(db);
    const person = await requirePerson(db, id);
    const actorRow = await requireActor(db, authCtx.userId);
    const resp = await loadResponsibilities(db, id);
    return { actorRow, actor: toActor(actorRow), person, target: toTarget(person), defs, resp };
  }

  private planRoles(l: Loaded, body: RoleChangeBody) {
    if (!holds(l.actor.permissions, "role.update")) {
      throw new ForbiddenError("This action requires the following permission(s): role.update.");
    }
    const r = resolveRoleChange({
      actor: l.actor,
      target: l.target,
      add: body.addRoleKeys ?? [],
      remove: body.removeRoleKeys ?? [],
      defs: l.defs,
    });
    if (r.denial) throw roleChangeDenialError(r.denial);
    const denied = roleGrantsOf(l.person).filter((role) =>
      r.removed.includes(role.key) && !coversAll(l.actor.permissions, role.permissions),
    );
    if (denied.length) throw roleChangeDenialError({
      code: "ROLE_NOT_DELEGABLE",
      message: "You can only remove roles whose permissions you hold yourself.",
      roleKeys: [...new Set(denied.map((role) => role.key))],
    });
    return r;
  }

  private rolePreview(
    authCtx: AuthContext,
    l: Loaded,
    body: RoleChangeBody,
    plan: ReturnType<StaffAccessService["planRoles"]>,
  ): StaffOperationPreviewDto {
    const removingTeacher = plan.removed.includes("teacher");
    const hasDuties = l.resp.classTeacherArms.length > 0 || l.resp.assignmentIds.length > 0;
    const blockers: StaffBlockerDto[] = [];
    const requiredDecisions: StaffRequiredDecisionDto[] = [];
    if (removingTeacher && hasDuties && body.responsibilityDecision !== "RELEASE") {
      blockers.push({
        code: "ACTIVE_TEACHING_RESPONSIBILITIES",
        message: "This person is a class teacher or has active teaching assignments that need the teacher role.",
        details: { classTeacherArms: l.resp.classTeacherArms, activeTeachingAssignmentCount: l.resp.assignmentIds.length },
      });
      requiredDecisions.push({
        key: "responsibilityDecision",
        options: ["RELEASE"],
        message: "RELEASE removes them as class teacher and switches off their teaching assignments. Marks, results and attendance are kept.",
      });
    }
    const grants = roleGrantsOf(l.person);
    const before = unionPermissions(grants);
    const after = unionPermissions([
      ...grants.filter((role) => !plan.removed.includes(role.key)),
      ...plan.added.map((key) => l.defs.get(key)!),
    ]);
    const adminGrant = plan.added.includes("admin");
    const { token, expiresAt } = signPreview(this.roleDigest(authCtx, l, body));
    return {
      operation: "CHANGE_ROLES",
      previewToken: token,
      expiresAt: expiresAt.toISOString(),
      target: { id: l.person.id, displayName: displayOf(l.person) },
      canConfirm: blockers.length === 0,
      blockers,
      requiredDecisions,
      requiresReason: plan.removed.length > 0 || adminGrant,
      requiresReauthentication: adminGrant,
      impact: {
        rolesBefore: roleKeysOf(l.person).sort(),
        rolesAfter: [...plan.resulting].sort(),
        permissionsGained: [...after].filter((p) => !before.has(p)).sort(),
        permissionsLost: [...before].filter((p) => !after.has(p)).sort(),
        sessionsToEnd: 0,
        classTeacherArms: l.resp.classTeacherArms,
        activeTeachingAssignmentCount: l.resp.assignmentIds.length,
        lifecycleBefore: l.target.lifecycle,
        lifecycleAfter: l.target.lifecycle,
      },
    };
  }

  private roleDigest(authCtx: AuthContext, l: Loaded, body: RoleChangeBody): string {
    return digestOf({
      v: STAFF_POLICY_VERSION,
      op: "CHANGE_ROLES",
      school: authCtx.schoolId,
      actor: { id: l.actorRow.id, version: l.actorRow.accessVersion, roles: roleGrantsOf(l.actorRow).sort((a, b) => a.id.localeCompare(b.id)) },
      target: { id: l.person.id, version: l.person.accessVersion, roles: roleGrantsOf(l.person).sort((a, b) => a.id.localeCompare(b.id)) },
      add: [...(body.addRoleKeys ?? [])].sort(),
      remove: [...(body.removeRoleKeys ?? [])].sort(),
      decision: body.responsibilityDecision ?? null,
      arms: l.resp.classTeacherArms.map((a) => a.armId).sort(),
      assignments: [...l.resp.assignmentIds].sort(),
    });
  }

  private assertLifecycle(l: Loaded, op: "SUSPEND" | "REACTIVATE"): void {
    const holdsPerm = holds(l.actor.permissions, "user.deactivate");
    if (!holdsPerm) throw new ForbiddenError("This action requires the following permission(s): user.deactivate.");
    const denial = lifecycleDenial(l.actor, l.target, op);
    if (denial === "WRONG_STATE") {
      throw new ConflictError(
        "INVALID_LIFECYCLE_TRANSITION",
        op === "SUSPEND" ? `Only active staff can be suspended (this person is ${l.target.lifecycle}).` : `Only suspended staff can be reactivated (this person is ${l.target.lifecycle}).`,
        { from: l.target.lifecycle, operation: op },
      );
    }
    if (denial) throw new ForbiddenError(denial, manageMessage(denial), { code: denial });
  }

  private async lifecyclePreview(db: PrismaClient, authCtx: AuthContext, l: Loaded, op: "SUSPEND" | "REACTIVATE"): Promise<StaffOperationPreviewDto> {
    const blockers: StaffBlockerDto[] = [];
    if (op === "REACTIVATE" && !roleKeysOf(l.person).some((k) => classifyRole(k) === "BASE")) {
      blockers.push({ code: "NO_BASE_ROLE", message: "This person holds no main role. Give them one first, then reactivate." });
    }
    const sessions = op === "SUSPEND" ? await countLiveSessions(db, l.person.id) : 0;
    const { token, expiresAt } = signPreview(this.lifecycleDigest(authCtx, l, op));
    const keys = roleKeysOf(l.person).sort();
    return {
      operation: op,
      previewToken: token,
      expiresAt: expiresAt.toISOString(),
      target: { id: l.person.id, displayName: displayOf(l.person) },
      canConfirm: blockers.length === 0,
      blockers,
      requiredDecisions: [],
      requiresReason: op === "SUSPEND",
      requiresReauthentication: op === "SUSPEND",
      impact: {
        rolesBefore: keys,
        rolesAfter: keys,
        permissionsGained: [],
        permissionsLost: [],
        sessionsToEnd: sessions,
        classTeacherArms: l.resp.classTeacherArms,
        activeTeachingAssignmentCount: l.resp.assignmentIds.length,
        lifecycleBefore: l.target.lifecycle,
        lifecycleAfter: op === "SUSPEND" ? "SUSPENDED" : "ACTIVE",
      },
    };
  }

  private lifecycleDigest(authCtx: AuthContext, l: Loaded, op: StaffOperation): string {
    return digestOf({
      v: STAFF_POLICY_VERSION,
      op,
      school: authCtx.schoolId,
      actor: { id: l.actorRow.id, version: l.actorRow.accessVersion, roles: [...l.actor.roleKeys].sort() },
      target: { id: l.person.id, version: l.person.accessVersion, state: l.target.lifecycle },
    });
  }

  private checkProof(token: string, expectedDigest: string): void {
    const verdict = verifyPreview(token, expectedDigest);
    if (verdict === "OK") return;
    if (verdict === "INVALID") throw new ValidationError("INVALID_PREVIEW", "That preview is not valid. Start again.");
    throw new ConflictError(
      "STALE_PREVIEW",
      verdict === "EXPIRED"
        ? `That preview expired after ${STAFF_PREVIEW_TTL_MS / 60000} minutes. Review it again.`
        : "Something changed since you reviewed this. Review it again.",
      { reason: verdict },
    );
  }

  /** A retry of an operation that already succeeded under this key. */
  private assertReplayAuthority(l: Loaded, operation: string): void {
    const perm = operation === "CHANGE_ROLES" ? "role.update" : operation === "REVOKE_SESSIONS" ? "user.update" : "user.deactivate";
    // The replay response carries the person's current detail, so today's
    // read permission is required as well as today's operation permission.
    if (!holds(l.actor.permissions, perm) || !holds(l.actor.permissions, "user.read")) throw new ForbiddenError(`This action requires the following permission(s): ${perm}.`);
    const denial = manageDenial(l.actor, l.target);
    if (denial) throw new ForbiddenError(denial, manageMessage(denial), { code: denial });
  }

  private async replay(
    db: PrismaClient,
    authCtx: AuthContext,
    l: Loaded,
    id: string,
    key: string | null,
    operation: string,
    inputDigest: string,
  ): Promise<{ effects: { rolesAdded: string[]; rolesRemoved: string[]; classTeacherArmsReleased: number; teachingAssignmentsReleased: number }; sessionsEnded: number } | null> {
    if (!key) return null;
    const prior = await findPriorByKey(db, { schoolId: authCtx.schoolId, actorId: authCtx.userId, targetId: id, key });
    if (!prior) return null;
    // A replay is a new request: the caller must hold today's authority over
    // today's target, exactly as a fresh call would. Only then are the
    // recorded effects and the target's current detail returned.
    this.assertReplayAuthority(l, operation);
    const m = prior.metadata;
    if (prior.action === "__OTHER__" || m.operation !== operation || m.inputDigest !== inputDigest) {
      throw new ConflictError("IDEMPOTENCY_KEY_REUSED", "That Idempotency-Key was already used for a different request.");
    }
    return {
      effects: {
        rolesAdded: asStrings(m.rolesAdded),
        rolesRemoved: asStrings(m.rolesRemoved),
        classTeacherArmsReleased: Number(m.classTeacherArmsReleased ?? 0),
        teachingAssignmentsReleased: Number(m.teachingAssignmentsReleased ?? 0),
      },
      sessionsEnded: Number(m.sessionsEnded ?? 0),
    };
  }

  /** Defence in depth: a school never ends up with no active owner. */
  private async assertOwnerRemains(db: PrismaClient): Promise<void> {
    const owners = await db.userRole.count({ where: { role: { key: "owner", schoolId: null }, user: { isActive: true } } });
    if (owners < 1) throw new ConflictError("LAST_OWNER", "A school must always keep at least one active owner.");
  }

  private async assertNotLastOwner(db: PrismaClient, targetId: string): Promise<void> {
    const owners = await db.userRole.findMany({
      where: { role: { key: "owner", schoolId: null }, user: { isActive: true } },
      select: { userId: true },
    });
    if (owners.length > 0 && owners.every((o) => o.userId === targetId)) {
      throw new ConflictError("LAST_OWNER", "A school must always keep at least one active owner.");
    }
  }

  private outcome(
    operation: StaffOperationOutcomeDto["operation"],
    staff: StaffOperationOutcomeDto["staff"],
    replayed: boolean,
    effects: Partial<StaffOperationOutcomeDto["effects"]>,
    warnings: StaffOperationOutcomeDto["warnings"] = [],
  ): StaffOperationOutcomeDto {
    return {
      operation,
      staff,
      replayed,
      warnings,
      effects: {
        sessionsEnded: 0,
        rolesAdded: [],
        rolesRemoved: [],
        classTeacherArmsReleased: 0,
        teachingAssignmentsReleased: 0,
        fieldsChanged: [],
        ...effects,
      },
    };
  }

  /** Marks the person revoked and clears known entries. False when Redis could not be reached; never throws. */
  private async forgetCached(userId: string, tokenHashes: string[]): Promise<boolean> {
    const ok = await revokeUserSessionCache(this.redis, userId, tokenHashes);
    if (!ok) this.logger.error(`session cache could not be cleared for a revoked user; entries expire within ${SESSION_CACHE_TTL_SECONDS}s`);
    return ok;
  }
}

/**
 * Serialises concurrent use of one Idempotency-Key within a school, even
 * across different actor/target pairs that take no shared row lock. Taken
 * before the people locks in every confirm, so lock order is consistent.
 * Transaction-scoped: released on commit or rollback. The key itself is
 * never stored by this lock (only its hash reaches Postgres).
 */
async function lockIdempotencyKey(db: PrismaClient, schoolId: string, key: string | null): Promise<void> {
  if (!key) return;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${schoolId}:${key}`}, 0))`;
}

function assertKey(key: string | null): void {
  if (key !== null && !KEY_RE.test(key)) {
    throw new ValidationError("INVALID_IDEMPOTENCY_KEY", "Idempotency-Key must be 8–128 characters of letters, digits, '-' or '_'.");
  }
}

function displayOf(p: PersonRow): string {
  return [p.firstName, p.middleName, p.lastName].filter(Boolean).join(" ");
}

function asStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}
