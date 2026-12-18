import { Inject, Injectable, Logger } from "@nestjs/common";
import type Redis from "ioredis";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  type ListStaffQueryParsed,
  type StaffActivityItemDto,
  type StaffActivityQuery,
  type StaffActivityResponse,
  type StaffDetailDto,
  type StaffListResponse,
  type StaffOperationOutcomeDto,
  type StaffRoleCatalogueResponse,
  type UpdateStaffInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { verifyPassword } from "../../common/auth/password";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { revokeUserSessionCache, SESSION_CACHE_TTL_SECONDS } from "../../common/auth/session-cache.js";
import { EmailService } from "../../common/email/email.service";
import { redactEmail } from "../../common/redact";
import {
  STAFF_POLICY_VERSION,
  actorTier,
  classifyRole,
  coversAll,
  holds,
  manageDenial,
  manageMessage,
  profileEditDenial,
} from "./staff-authority";
import {
  ACTIVITY_SUMMARY_KEYS,
  STAFF_ACTIVITY_LABELS,
  STAFF_AUDIT,
  writeStaffAudit,
} from "./staff-audit";
import { adminEmailChangeEnabled } from "./staff-flags";
import { StaffReauthLimiter } from "./staff-reauth-limiter";
import { revokeAllAccess } from "./staff-sessions";
import {
  PERSON_SELECT,
  buildDetail,
  displayName,
  isUuid,
  loadRoleDefs,
  lockPeople,
  requirePerson,
  toActor,
  toListItem,
  toTarget,
  type PersonRow,
} from "./staff-store";

export interface StaffRequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

const STAFF_ROLES = ["owner", "admin"] as const;
// Directory read also for school-oversight appointments (principal/head/vice):
// they need to see who teaches what. Detail/activity/writes stay owner/admin.
const STAFF_LIST_ROLES = ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "secretary"] as const;

@Injectable()
export class StaffService {
  private readonly logger = new Logger(StaffService.name);

  constructor(
    @Inject(REDIS_AUTH_CLIENT) private readonly redis: Redis,
    private readonly email: EmailService,
    private readonly reauth: StaffReauthLimiter,
  ) {}

  // -------------------------------------------------------------------------
  // GET /staff — the directory
  // -------------------------------------------------------------------------
  async list(authCtx: AuthContext, query: ListStaffQueryParsed): Promise<StaffListResponse> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_LIST_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      const defs = await loadRoleDefs(db);
      const and: Prisma.UserWhereInput[] = [{ isPlatformAdmin: false }];
      switch (query.lifecycle) {
        case "CURRENT":
          and.push({ archivedAt: null });
          break;
        case "ACTIVE":
          and.push({ archivedAt: null, employmentStatus: "ACTIVE", isActive: true });
          break;
        case "SUSPENDED":
          and.push({ archivedAt: null, employmentStatus: "ACTIVE", isActive: false });
          break;
        case "ENDED":
          and.push({ archivedAt: null, employmentStatus: "ENDED" });
          break;
        case "ARCHIVED":
          and.push({ archivedAt: { not: null } });
          break;
        case "ALL":
          break;
      }
      if (query.role) and.push({ roles: { some: { role: { key: query.role } } } });
      if (query.search) {
        const contains = { contains: query.search, mode: "insensitive" as const };
        and.push({
          OR: [
            { firstName: contains },
            { lastName: contains },
            { middleName: contains },
            { email: contains },
            { phone: { contains: query.search } },
            { teacherProfile: { is: { staffNumber: contains } } },
          ],
        });
      }
      const where: Prisma.UserWhereInput = { AND: and };

      const [total, rows] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          where,
          select: PERSON_SELECT,
          orderBy: [{ lastName: "asc" }, { firstName: "asc" }, { id: "asc" }],
          skip: (query.page - 1) * query.pageSize,
          take: query.pageSize,
        }),
      ]);
      return {
        data: rows.map((r) => toListItem(r, defs, authCtx.userId)),
        meta: { page: query.page, pageSize: query.pageSize, total },
      };
    });
  }

  // -------------------------------------------------------------------------
  // GET /staff/:id
  // -------------------------------------------------------------------------
  async detail(authCtx: AuthContext, id: string): Promise<StaffDetailDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const defs = await loadRoleDefs(db);
      const person = await requirePerson(db, id);
      const actorRow = await requireActor(db, authCtx.userId);
      return buildDetail(db, { person, actorRow, defs });
    });
  }

  // -------------------------------------------------------------------------
  // GET /staff/roles — what the caller may hand out
  // -------------------------------------------------------------------------
  async roleCatalogue(authCtx: AuthContext): Promise<StaffRoleCatalogueResponse> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const defs = await loadRoleDefs(db);
      const actor = toActor(await requireActor(db, authCtx.userId));
      const tier = actorTier(actor.roleKeys);
      const data = [...defs.values()].map((d) => {
        const kind = classifyRole(d.key);
        let reasonCode: string | undefined;
        if (d.key === "owner") reasonCode = "OWNER_ROLE_NOT_ASSIGNABLE";
        else if (tier === "ADMIN" && d.key === "admin") reasonCode = "ADMIN_OWNER_ONLY";
        else if (!coversAll(actor.permissions, d.permissions)) reasonCode = "ROLE_NOT_DELEGABLE";
        return {
          key: d.key,
          name: d.name,
          description: d.description,
          kind,
          permissionCount: d.permissions.includes("*") ? -1 : d.permissions.length,
          assignable: reasonCode === undefined,
          ...(reasonCode ? { reasonCode } : {}),
        };
      });
      return { data, policyVersion: STAFF_POLICY_VERSION };
    });
  }

  // -------------------------------------------------------------------------
  // GET /staff/:id/activity
  // -------------------------------------------------------------------------
  async activity(authCtx: AuthContext, id: string, query: StaffActivityQuery): Promise<StaffActivityResponse> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    const page = Math.max(1, Number(query.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize ?? 25)));

    return withTenant(authCtx.schoolId, async (db) => {
      await requirePerson(db, id);
      const where: Prisma.AuditLogWhereInput = {
        schoolId: authCtx.schoolId,
        action: { in: Object.keys(STAFF_ACTIVITY_LABELS) },
        entityId: id,
        entityType: { in: ["user", "teacher_profile"] },
      };
      // Old teacher-profile rows name the person in metadata, not entityId.
      const legacy: Prisma.AuditLogWhereInput = {
        schoolId: authCtx.schoolId,
        action: { startsWith: "teacher-profile." },
        metadata: { path: ["profileUserId"], equals: id },
      };
      const full: Prisma.AuditLogWhereInput = { OR: [where, legacy] };
      const [total, rows] = await Promise.all([
        db.auditLog.count({ where: full }),
        db.auditLog.findMany({
          where: full,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
          select: { id: true, action: true, userId: true, metadata: true, createdAt: true },
        }),
      ]);
      const actorIds = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
      const actors = actorIds.length
        ? await db.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, firstName: true, middleName: true, lastName: true } })
        : [];
      const byId = new Map(actors.map((a) => [a.id, a]));
      const data: StaffActivityItemDto[] = rows.map((r) => {
        const meta = (r.metadata ?? {}) as Record<string, unknown>;
        const summary: Record<string, unknown> = {};
        for (const k of ACTIVITY_SUMMARY_KEYS) if (meta[k] !== undefined) summary[k] = meta[k];
        const actor = r.userId ? byId.get(r.userId) : undefined;
        return {
          id: r.id,
          at: r.createdAt.toISOString(),
          action: r.action,
          label: STAFF_ACTIVITY_LABELS[r.action] ?? r.action,
          actor: r.userId ? { id: r.userId, displayName: actor ? displayName(actor) : "Former staff member" } : null,
          reason: typeof meta.reason === "string" ? meta.reason : null,
          summary,
        };
      });
      return { data, meta: { page, pageSize, total } };
    });
  }

  // -------------------------------------------------------------------------
  // PATCH /staff/:id — identity, employment and professional details
  // -------------------------------------------------------------------------
  async update(
    authCtx: AuthContext,
    id: string,
    input: UpdateStaffInput,
    reqCtx: StaffRequestContext,
  ): Promise<StaffOperationOutcomeDto> {
    await assertUserActiveAndHasOneOf(authCtx, STAFF_ROLES);
    if (!isUuid(id)) throw new NotFoundError("Staff member not found.");

    const emailChange = input.email !== undefined;
    if (emailChange && !adminEmailChangeEnabled()) {
      throw new ForbiddenError("EMAIL_CHANGE_DISABLED", "Changing a staff member's sign-in email is not available yet. Ask them to contact support, or invite them again with the correct address.");
    }
    if (emailChange) {
      if (!input.reason) throw new ValidationError("REASON_REQUIRED", "Changing a sign-in email needs a reason.");
      await reauthenticate(authCtx, input.currentPassword, this.reauth);
    }

    const result = await withTenant(authCtx.schoolId, async (db) => {
      await lockPeople(db, [authCtx.userId, id]);
      const defs = await loadRoleDefs(db);
      const person = await requirePerson(db, id);
      const actorRow = await requireActor(db, authCtx.userId);
      const actor = toActor(actorRow);
      const target = toTarget(person);

      if (!holds(actor.permissions, "user.update")) {
        throw new ForbiddenError("This action requires the following permission(s): user.update.");
      }
      const denial = profileEditDenial(actor, target);
      if (denial) throw new ForbiddenError(denial, manageMessage(denial), { code: denial });
      if (target.lifecycle === "ARCHIVED") {
        throw new ConflictError("INVALID_LIFECYCLE_TRANSITION", "Archived staff cannot be edited. Restore them first.");
      }
      if (emailChange) {
        // Who can sign in as someone is an access matter: the strict gate.
        const strict = manageDenial(actor, target);
        if (strict) throw new ForbiddenError(strict, manageMessage(strict), { code: strict });
      }

      const data: Prisma.UserUpdateInput = {};
      const changed: string[] = [];
      const plain: Record<string, { before: unknown; after: unknown }> = {};
      const set = <K extends string>(field: K, column: keyof Prisma.UserUpdateInput, next: unknown, prev: unknown, loggable = false) => {
        if (next === undefined) return;
        const same = next instanceof Date || prev instanceof Date ? asDate(next) === asDate(prev) : next === prev;
        if (same) return;
        (data as Record<string, unknown>)[column as string] = next;
        changed.push(field);
        if (loggable) plain[field] = { before: asLogValue(prev), after: asLogValue(next) };
      };
      set("firstName", "firstName", input.firstName, person.firstName);
      set("middleName", "middleName", input.middleName, person.middleName);
      set("lastName", "lastName", input.lastName, person.lastName);
      set("department", "department", input.department, person.department, true);
      set("jobTitle", "jobTitle", input.jobTitle, person.jobTitle, true);
      set("employmentType", "employmentType", input.employmentType, person.employmentType, true);
      if (input.employmentStartDate !== undefined) {
        const next = input.employmentStartDate === null ? null : new Date(`${input.employmentStartDate}T00:00:00Z`);
        set("employmentStartDate", "employmentStartDate", next, person.employmentStartDate, true);
      }
      if (input.phone !== undefined && input.phone !== person.phone) {
        data.phone = input.phone;
        data.phoneVerified = false;
        changed.push("phone");
      }
      let emailBefore: string | null = null;
      if (emailChange && input.email !== person.email) {
        emailBefore = person.email;
        data.email = input.email;
        data.emailVerified = false;
        changed.push("email");
      }

      // Own-school duplicates give a precise answer; the global unique index
      // is the backstop (and says nothing about which school holds it).
      if (data.email) {
        const clash = await db.user.findFirst({ where: { email: data.email as string, id: { not: id } }, select: { id: true } });
        if (clash) throw new ConflictError("EMAIL_TAKEN", "That email is already used by another account.");
      }
      if (data.phone) {
        const clash = await db.user.findFirst({ where: { phone: data.phone as string, id: { not: id } }, select: { id: true } });
        if (clash) throw new ConflictError("PHONE_TAKEN", "That phone number is already used by another account.");
      }

      const prof = input.professionalProfile;
      let profileChanged = false;
      if (prof && Object.values(prof).some((v) => v !== undefined)) {
        const existing = person.teacherProfile;
        if (!existing) {
          throw new ConflictError(
            "NO_PROFESSIONAL_PROFILE",
            "This person has no professional profile yet. Staff numbers and qualifications can only be edited once one exists.",
          );
        }
        if (prof.staffNumber !== undefined && prof.staffNumber !== existing.staffNumber) {
          const clash = await db.teacherProfile.findFirst({ where: { staffNumber: prof.staffNumber, id: { not: existing.id } }, select: { id: true } });
          if (clash) throw new ConflictError("STAFF_NUMBER_TAKEN", "That staff number is already in use.");
        }
        const pdata: Prisma.TeacherProfileUpdateInput = {};
        for (const [k, v] of Object.entries(prof)) {
          if (v !== undefined && (existing as Record<string, unknown>)[k] !== v) {
            (pdata as Record<string, unknown>)[k] = v;
            changed.push(`professionalProfile.${k}`);
            profileChanged = true;
          }
        }
        if (profileChanged) await db.teacherProfile.update({ where: { id: existing.id }, data: pdata });
      }

      if (changed.length === 0) {
        return { changed, endedTokens: [] as string[], emailBefore: null, emailAfter: null, outcomeDetail: await buildDetail(db, { person, actorRow, defs }) };
      }

      let endedTokens: string[] = [];
      try {
        if (Object.keys(data).length > 0) await db.user.update({ where: { id }, data });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          throw new ConflictError(
            data.email && !data.phone ? "EMAIL_TAKEN" : data.phone && !data.email ? "PHONE_TAKEN" : "EMAIL_OR_PHONE_TAKEN",
            "That email or phone number is already used by another account.",
          );
        }
        throw e;
      }

      let sessionsEnded = 0;
      if (emailBefore !== null || (data.email && !person.email)) {
        // A new sign-in email ends every session and every pending reset link
        // sent to the old one, and bumps the version so an in-flight preview of
        // anything else about this person is refused.
        const ended = await revokeAllAccess(db, id, { devices: false });
        endedTokens = ended.tokenHashes;
        sessionsEnded = ended.sessionsEnded;
        await db.user.update({ where: { id }, data: { accessVersion: { increment: 1 } } });
      }

      await writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.profileUpdate,
        targetId: id,
        ipAddress: reqCtx.ipAddress,
        reason: input.reason ?? null,
        metadata: {
          fieldsChanged: changed,
          emailChanged: changed.includes("email"),
          sessionsEnded,
          ...(changed.includes("email") ? { emailBefore: redactEmail(emailBefore), emailAfter: redactEmail(input.email ?? null) } : {}),
          ...(Object.keys(plain).length ? { changes: plain } : {}),
        },
      });

      const fresh = await requirePerson(db, id);
      return {
        changed,
        endedTokens,
        emailBefore: changed.includes("email") ? emailBefore : null,
        emailAfter: changed.includes("email") ? (input.email ?? null) : null,
        sessionsEnded,
        outcomeDetail: await buildDetail(db, { person: fresh, actorRow, defs }),
      };
    });

    const warnings: StaffOperationOutcomeDto["warnings"] = [];
    if (result.emailAfter && !(await this.afterCommit(id, result.endedTokens))) warnings.push("SESSION_CACHE_NOT_CLEARED");
    if (result.emailAfter && !(await this.notifyEmailChange(result.emailBefore, result.emailAfter))) {
      warnings.push("NOTIFICATION_NOT_SENT");
    }

    return {
      operation: "UPDATE_PROFILE",
      staff: result.outcomeDetail,
      replayed: false,
      warnings,
      effects: {
        sessionsEnded: "sessionsEnded" in result ? (result.sessionsEnded ?? 0) : 0,
        rolesAdded: [],
        rolesRemoved: [],
        classTeacherArmsReleased: 0,
        teachingAssignmentsReleased: 0,
        fieldsChanged: result.changed,
      },
    };
  }

  /**
   * Post-commit: mark the person revoked and forget cached sessions. The
   * marker is set even when no session rows ended, so a stale cache entry
   * cannot survive an email change. Never fails the committed operation.
   */
  private async afterCommit(userId: string, tokenHashes: string[]): Promise<boolean> {
    const ok = await revokeUserSessionCache(this.redis, userId, tokenHashes);
    if (!ok) this.logger.error(`session cache could not be cleared for a revoked user; entries expire within ${SESSION_CACHE_TTL_SECONDS}s`);
    return ok;
  }

  /**
   * Tells both addresses. Returns false when ANY notice could not be handed to
   * the provider; the caller reports that as a warning, never as success. The
   * address itself is never written to the log.
   */
  private async notifyEmailChange(before: string | null, after: string): Promise<boolean> {
    const subject = "Your SchoolKit sign-in email was changed";
    let allSent = true;
    const send = async (to: string, html: string) => {
      try {
        await this.email.send({ to, subject, html, purpose: "staff-email-changed" });
      } catch (e) {
        allSent = false;
        this.logger.warn(`email-change notice to ${redactEmail(to)} failed: ${e instanceof Error ? e.message : "error"}`);
      }
    };
    const note = "<p>An administrator at your school changed the email you use to sign in to SchoolKit. You have been signed out everywhere. If you did not expect this, contact your school administrator straight away.</p>";
    if (before) await send(before, `${note}<p>Your sign-in email is now ${escapeHtml(redactEmail(after) ?? "a new address")}.</p>`);
    await send(after, `${note}<p>Sign in with this address and your usual password, or use "Forgot password".</p>`);
    return allSent;
  }
}

// ---------------------------------------------------------------------------

export async function requireActor(db: PrismaClient, userId: string): Promise<PersonRow> {
  const row = await db.user.findUnique({ where: { id: userId }, select: PERSON_SELECT });
  if (!row) throw new UnauthorizedError("INVALID_SESSION", "Session is invalid or has been revoked.");
  if (!row.isActive) throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  return row;
}

/**
 * Re-checks the signed-in administrator's own password before a high-risk
 * action. The response never says anything about the target. Failures are
 * audited so repeated guessing by a stolen session is visible.
 */
export async function reauthenticate(
  authCtx: AuthContext,
  password: string | undefined,
  limiter: StaffReauthLimiter,
): Promise<void> {
  if (!password) {
    throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Enter your password to confirm this action.");
  }
  const hash = await withTenant(authCtx.schoolId, async (db) =>
    (await db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true, isActive: true } })) ?? null,
  );
  if (!hash || !hash.isActive) throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
  const ok = await limiter.attempt(authCtx.schoolId, authCtx.userId, async () =>
    hash.passwordHash ? verifyPassword(hash.passwordHash, password) : false,
  );
  if (!ok) {
    await withTenant(authCtx.schoolId, (db) =>
      writeStaffAudit(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        action: STAFF_AUDIT.reauthFailed,
        targetId: authCtx.userId,
        ipAddress: null,
      }),
    ).catch(() => undefined);
    throw new ForbiddenError("REAUTHENTICATION_FAILED", "That password is not correct.");
  }
}

function asDate(v: unknown): string | null {
  return v instanceof Date ? v.toISOString().slice(0, 10) : v === null || v === undefined ? null : String(v);
}
function asLogValue(v: unknown): unknown {
  return v instanceof Date ? v.toISOString().slice(0, 10) : (v ?? null);
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}
