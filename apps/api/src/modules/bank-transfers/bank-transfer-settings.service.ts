import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ForbiddenError,
  type BankTransferSettingsDto,
  type UpdateBankTransferSettingsInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import * as password from "../../common/auth/password.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { evaluateAvailability, SCHOOL_TRANSFER_SELECT } from "./bank-transfer-availability.js";

const AUDIT_SETTINGS = "bank-transfer.settings.update";

interface RequestContext {
  ipAddress: string | null;
}

// School-level opt-in and destination for Direct Bank Transfer (issue #577).
//
// The destination is the SAME three school columns PATCH /schools/me already
// writes (docs/modules/school-bank-details.md) — one source of truth, so the
// two surfaces cannot disagree about where parents are told to pay. What this
// adds is the control the older surface lacks: changing where money is sent
// needs the signed-in user's password again, and every change is audited old →
// new. The Paystack subaccount and payout account are never touched.
@Injectable()
export class BankTransferSettingsService {
  constructor(private readonly features: FeatureSwitchesService) {}

  async get(authCtx: AuthContext): Promise<BankTransferSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, (db) => this.read(db, authCtx.schoolId));
  }

  async update(
    authCtx: AuthContext,
    input: UpdateBankTransferSettingsInput,
    reqCtx: RequestContext,
  ): Promise<BankTransferSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const before = await withTenant(authCtx.schoolId, (db) =>
      db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: SCHOOL_TRANSFER_SELECT }),
    );
    const next = {
      bankName: input.bankName ?? before.bankName,
      bankAccountName: input.accountName ?? before.bankAccountName,
      bankAccountNumber: input.accountNumber ?? before.bankAccountNumber,
    };
    const destinationChanges =
      next.bankName !== before.bankName ||
      next.bankAccountName !== before.bankAccountName ||
      next.bankAccountNumber !== before.bankAccountNumber;

    if (destinationChanges) await this.reauthenticate(authCtx, input.currentPassword);

    return withTenant(authCtx.schoolId, async (db) => {
      const data: Record<string, unknown> = {};
      if (input.enabled !== undefined) data.directBankTransferEnabled = input.enabled;
      if (destinationChanges) {
        data.bankName = next.bankName;
        data.bankAccountName = next.bankAccountName;
        data.bankAccountNumber = next.bankAccountNumber;
      }
      if (Object.keys(data).length > 0) {
        await db.school.update({ where: { id: authCtx.schoolId }, data });
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT_SETTINGS,
            entityType: "school",
            entityId: authCtx.schoolId,
            ipAddress: reqCtx.ipAddress,
            metadata: {
              changed: Object.keys(data),
              // Old → new, like PATCH /schools/me: a redirected account number
              // and a legitimate correction must be distinguishable afterwards.
              ...(input.enabled !== undefined
                ? { enabled: { from: before.directBankTransferEnabled, to: input.enabled } }
                : {}),
              ...(destinationChanges
                ? {
                    bankName: { from: before.bankName, to: next.bankName },
                    accountName: { from: before.bankAccountName, to: next.bankAccountName },
                    accountNumber: { from: before.bankAccountNumber, to: next.bankAccountNumber },
                  }
                : {}),
            },
          },
        });
      }
      return this.read(db, authCtx.schoolId);
    });
  }

  private async reauthenticate(authCtx: AuthContext, currentPassword: string | undefined): Promise<void> {
    const fail = (): never => {
      throw new ForbiddenError(
        "REAUTHENTICATION_REQUIRED",
        "Enter your current password to change where parents are told to pay.",
      );
    };
    if (!currentPassword) return fail();
    const user = await withTenant(authCtx.schoolId, (db) =>
      db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true, isActive: true } }),
    );
    if (!user?.isActive || !user.passwordHash) return fail();
    const ok = await password.verifyPassword(user.passwordHash, currentPassword).catch(() => false);
    if (!ok) fail();
  }

  private async read(
    db: Parameters<Parameters<typeof withTenant>[1]>[0],
    schoolId: string,
  ): Promise<BankTransferSettingsDto> {
    const school = await db.school.findUniqueOrThrow({ where: { id: schoolId }, select: SCHOOL_TRANSFER_SELECT });
    const a = evaluateAvailability(this.features, school);
    const pendingClaimCount = await db.bankTransferClaim.count({ where: { schoolId, status: "PENDING" } });
    return {
      enabled: school.directBankTransferEnabled,
      platformFeatureEnabled: a.platformFeatureEnabled,
      bankName: school.bankName,
      accountName: school.bankAccountName,
      accountNumber: school.bankAccountNumber,
      destinationComplete: a.destination !== null,
      effective: a.reason === null,
      unavailableReason: a.reason,
      pendingClaimCount,
    };
  }
}
