import { Injectable } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  FINANCE_VISIBILITY_ROLE_KEYS,
  ValidationError,
  financeVisibilityOptionsForLevel,
  resolveFinanceVisibility,
  type FinanceVisibilityGrantDto,
  type FinanceVisibilitySettingsDto,
  type SetFinanceVisibilityInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { coerceFinanceGrant } from "../../common/auth/finance-visibility.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";

// Settings → Finance visibility (2026-12-19, Voclain). Owner/admin decide
// who beyond owner/admin/bursar may see the school's money, per leadership
// role or per person — and, since 2026-12-23, whether the bursar role (or
// one bursar) keeps student-credit adjustments, which are on by default.
// Every change is audited in the same transaction.
// The guard (PermissionsGuard + @FinanceOption) is the enforcement; this
// service only stores the choice.

const ROLE_LABELS: Record<string, string> = {
  bursar: "Bursar",
  principal: "Principal",
  head_teacher: "Head Teacher",
  vice_principal: "Vice Principal",
  assistant_head_teacher: "Assistant Head Teacher",
};

interface RequestContext {
  ipAddress: string | null;
}

@Injectable()
export class FinanceVisibilityService {
  async settings(authCtx: AuthContext): Promise<FinanceVisibilitySettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const [grants, users] = await Promise.all([
        db.financeVisibilityGrant.findMany({
          where: { schoolId: authCtx.schoolId },
          orderBy: [{ subjectType: "asc" }, { roleKey: "asc" }, { createdAt: "asc" }],
        }),
        db.user.findMany({
          where: { schoolId: authCtx.schoolId, isActive: true, roles: { some: {} } },
          select: {
            id: true,
            firstName: true,
            lastName: true,
            roles: { select: { role: { select: { key: true } } } },
          },
          orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        }),
      ]);

      const grantDtos = grants.map(toGrantDto);
      const coerced = grants.map(coerceFinanceGrant);

      return {
        roles: FINANCE_VISIBILITY_ROLE_KEYS.map((roleKey) => ({
          roleKey,
          label: ROLE_LABELS[roleKey] ?? roleKey,
          grant:
            grantDtos.find((g) => g.subjectType === "ROLE" && g.roleKey === roleKey) ?? null,
        })),
        people: users.map((u) => {
          const roleKeys = u.roles.map((r) => r.role.key);
          const resolved = resolveFinanceVisibility(roleKeys, u.id, coerced);
          return {
            id: u.id,
            name: `${u.firstName} ${u.lastName}`.trim(),
            roleKeys,
            isDefaultFinanceViewer: resolved.isDefaultFinanceViewer,
            grant:
              grantDtos.find((g) => g.subjectType === "USER" && g.userId === u.id) ?? null,
            effectiveLevel: resolved.level,
            effectiveOptions: resolved.options,
          };
        }),
      };
    });
  }

  async set(
    authCtx: AuthContext,
    input: SetFinanceVisibilityInput,
    req: RequestContext,
  ): Promise<FinanceVisibilitySettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    if (input.subjectType === "ROLE" && !input.roleKey) {
      throw new ValidationError("Choose a role.");
    }
    if (input.subjectType === "USER" && !input.userId) {
      throw new ValidationError("Choose a person.");
    }
    const options = financeVisibilityOptionsForLevel(input.level, input.options);

    await withTenant(authCtx.schoolId, async (db) => {
      if (input.subjectType === "USER") {
        const person = await db.user.findFirst({
          where: { id: input.userId, schoolId: authCtx.schoolId, isActive: true },
          select: { id: true },
        });
        if (!person) throw new ValidationError("Choose an active member of staff.");
      }

      const existing = await findGrant(db, authCtx.schoolId, input);
      const before = existing
        ? { level: existing.level, options: coerceFinanceGrant(existing).options }
        : null;

      const data = {
        schoolId: authCtx.schoolId,
        subjectType: input.subjectType,
        roleKey: input.subjectType === "ROLE" ? input.roleKey! : null,
        userId: input.subjectType === "USER" ? input.userId! : null,
        level: input.level,
        options,
        updatedBy: authCtx.userId,
      };
      const saved = existing
        ? await db.financeVisibilityGrant.update({ where: { id: existing.id }, data })
        : await db.financeVisibilityGrant.create({ data });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "finance.visibility.update",
          entityType: input.subjectType === "ROLE" ? "role" : "user",
          entityId: input.subjectType === "ROLE" ? input.roleKey! : input.userId!,
          ipAddress: req.ipAddress,
          metadata: {
            grantId: saved.id,
            subjectType: input.subjectType,
            roleKey: data.roleKey,
            targetUserId: data.userId,
            before,
            after: { level: input.level, options },
          },
        },
      });
    });

    return this.settings(authCtx);
  }

  /** Remove a grant entirely: role/person falls back to the default (OFF,
   *  or the role grant for a person). Audited like a set. */
  async clear(
    authCtx: AuthContext,
    input: Pick<SetFinanceVisibilityInput, "subjectType" | "roleKey" | "userId">,
    req: RequestContext,
  ): Promise<FinanceVisibilitySettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    await withTenant(authCtx.schoolId, async (db) => {
      const existing = await findGrant(db, authCtx.schoolId, input);
      if (!existing) return;
      await db.financeVisibilityGrant.delete({ where: { id: existing.id } });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "finance.visibility.clear",
          entityType: input.subjectType === "ROLE" ? "role" : "user",
          entityId: input.subjectType === "ROLE" ? (input.roleKey ?? "") : (input.userId ?? ""),
          ipAddress: req.ipAddress,
          metadata: {
            grantId: existing.id,
            subjectType: input.subjectType,
            roleKey: existing.roleKey,
            targetUserId: existing.userId,
            before: { level: existing.level, options: coerceFinanceGrant(existing).options },
            after: null,
          },
        },
      });
    });
    return this.settings(authCtx);
  }
}

async function findGrant(
  db: PrismaClient,
  schoolId: string,
  input: Pick<SetFinanceVisibilityInput, "subjectType" | "roleKey" | "userId">,
) {
  return db.financeVisibilityGrant.findFirst({
    where:
      input.subjectType === "ROLE"
        ? { schoolId, subjectType: "ROLE", roleKey: input.roleKey }
        : { schoolId, subjectType: "USER", userId: input.userId },
  });
}

function toGrantDto(row: {
  subjectType: string;
  roleKey: string | null;
  userId: string | null;
  level: string;
  options: unknown;
  updatedAt: Date;
  updatedBy: string | null;
}): FinanceVisibilityGrantDto {
  const coerced = coerceFinanceGrant(row);
  return {
    subjectType: coerced.subjectType,
    roleKey: coerced.roleKey,
    userId: coerced.userId,
    level: coerced.level,
    options: financeVisibilityOptionsForLevel(coerced.level, coerced.options),
    updatedAt: row.updatedAt.toISOString(),
    updatedBy: row.updatedBy,
  };
}
