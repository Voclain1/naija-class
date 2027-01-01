import { Injectable, Optional } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  SETTLEMENT_SECTIONS,
  type BankTransferSettingsDto,
  type SectionSettlementAccountDto,
  type SectionSettlementSettingsDto,
  type SettlementSection,
  type UpdateBankTransferSettingsInput,
  type UpdateSectionSettlementInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import { completeDestination } from "./bank-transfer-destination.js";
import { evaluateAvailability, SCHOOL_TRANSFER_SELECT } from "./bank-transfer-availability.js";
import { assertReauthenticated, destinationDiffers, supersedeOpenCheckouts } from "./bank-destination-change.js";
import { assertPaidEntitlement } from "../../common/plans/entitlement.js";
import { currentPlanEnforcement } from "../../common/plans/plan-limits.js";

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
  constructor(
    private readonly features: FeatureSwitchesService,
    @Optional() private readonly paystack?: PaystackService,
  ) {}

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
    const destinationChanges = destinationDiffers(before, {
      bankName: next.bankName,
      bankAccountName: next.bankAccountName,
      bankAccountNumber: next.bankAccountNumber,
    });

    if (destinationChanges) await assertReauthenticated(authCtx, input.currentPassword);

    return withTenant(authCtx.schoolId, async (db) => {
      const data: Record<string, unknown> = {};
      if (input.enabled !== undefined) { data.directBankTransferEnabled = input.enabled; data.bankDetailsEnabled = input.enabled; }
      if (destinationChanges) {
        data.bankName = next.bankName;
        data.bankAccountName = next.bankAccountName;
        data.bankAccountNumber = next.bankAccountNumber;
      }
      if (Object.keys(data).length > 0) {
        await db.school.update({ where: { id: authCtx.schoolId }, data });
        // Every checkout parents already hold now points at an account the
        // school no longer uses: supersede them (audited with their count).
        if (destinationChanges) {
          await supersedeOpenCheckouts(db, { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress, via: "bank-transfer-settings" });
        }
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


  // ─── Section settlement accounts ─────────────────────────────────────────
  // docs/modules/section-settlement-routing.md. Same controls as the
  // school-level destination above: owner/admin write, password re-ask on
  // any routing change, old → new audit, open checkouts superseded. This
  // service is one of the two allowlisted bank-destination writers
  // (bank-destination-writers.spec.ts).

  async getSections(authCtx: AuthContext): Promise<SectionSettlementSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => ({
      sections: await this.readSections(db, authCtx.schoolId),
    }));
  }

  async updateSection(
    authCtx: AuthContext,
    section: SettlementSection,
    input: UpdateSectionSettlementInput,
    reqCtx: RequestContext,
  ): Promise<SectionSettlementSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    // Phase B: configuring section routing is paid; reading it and deleting
    // it (back to school-level) stay open, existing routing keeps working.
    await assertPaidEntitlement(
      () => withTenant(authCtx.schoolId, (db) => db.school.findUnique({ where: { id: authCtx.schoolId }, select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true } })),
      this.features, authCtx.schoolId, "section-settlement", "Separate accounts by section", currentPlanEnforcement());
    const before = await withTenant(authCtx.schoolId, (db) =>
      db.schoolSettlementAccount.findUnique({
        where: { schoolId_section: { schoolId: authCtx.schoolId, section } },
      }),
    );
    const next = {
      bankName: input.bankName !== undefined ? input.bankName : (before?.bankName ?? null),
      bankAccountName:
        input.accountName !== undefined ? input.accountName : (before?.bankAccountName ?? null),
      bankAccountNumber:
        input.accountNumber !== undefined ? input.accountNumber : (before?.bankAccountNumber ?? null),
      bankDetailsEnabled: input.bankDetailsEnabled ?? before?.bankDetailsEnabled ?? false,
      paystackSubaccountCode:
        input.paystackSubaccountCode !== undefined
          ? input.paystackSubaccountCode
          : (before?.paystackSubaccountCode ?? null),
      paystackSplitCode:
        input.paystackSplitCode !== undefined
          ? input.paystackSplitCode
          : (before?.paystackSplitCode ?? null),
      paystackPaymentsEnabled:
        input.paystackPaymentsEnabled ?? before?.paystackPaymentsEnabled ?? false,
    };
    // A split is bound to exactly one subaccount (same rule as school-level):
    // replacing the subaccount without naming a new split clears the old one
    // and switches Paystack off until the new split is verified.
    const subaccountChanged =
      input.paystackSubaccountCode !== undefined &&
      input.paystackSubaccountCode !== (before?.paystackSubaccountCode ?? null);
    if (subaccountChanged && input.paystackSplitCode === undefined) {
      next.paystackSplitCode = null;
      if (input.paystackPaymentsEnabled === undefined) next.paystackPaymentsEnabled = false;
    }
    if (next.paystackPaymentsEnabled && (!next.paystackSubaccountCode || !next.paystackSplitCode)) {
      throw new ConflictError(
        "PAYSTACK_NOT_CONFIGURED",
        "Cannot enable Paystack for this section until both its subaccount and transaction split are set.",
      );
    }
    const routingChanges =
      destinationDiffers(
        {
          bankName: before?.bankName ?? null,
          bankAccountName: before?.bankAccountName ?? null,
          bankAccountNumber: before?.bankAccountNumber ?? null,
        },
        next,
      ) ||
      subaccountChanged ||
      next.paystackSplitCode !== (before?.paystackSplitCode ?? null);
    if (routingChanges) await assertReauthenticated(authCtx, input.currentPassword);
    // Verify a new subaccount code at save time, like PATCH /schools/me.
    if (subaccountChanged && next.paystackSubaccountCode) {
      if (!this.paystack) {
        throw new ConflictError("PAYSTACK_NOT_CONFIGURED", "Paystack is not configured.");
      }
      await this.paystack.getSubaccount(next.paystackSubaccountCode);
    }

    return withTenant(authCtx.schoolId, async (db) => {
      await db.schoolSettlementAccount.upsert({
        where: { schoolId_section: { schoolId: authCtx.schoolId, section } },
        create: { schoolId: authCtx.schoolId, section, ...next },
        update: next,
      });
      if (routingChanges) {
        await supersedeOpenCheckouts(db, {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          ipAddress: reqCtx.ipAddress,
          via: "section-settlement-settings",
        });
      }
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "bank-transfer.section-settlement.update",
          entityType: "school_settlement_account",
          entityId: section,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            section,
            created: !before,
            bankName: { from: before?.bankName ?? null, to: next.bankName },
            accountName: { from: before?.bankAccountName ?? null, to: next.bankAccountName },
            accountNumber: {
              from: before?.bankAccountNumber ?? null,
              to: next.bankAccountNumber,
            },
            bankDetailsEnabled: {
              from: before?.bankDetailsEnabled ?? false,
              to: next.bankDetailsEnabled,
            },
            paystackSubaccountCode: {
              from: before?.paystackSubaccountCode ?? null,
              to: next.paystackSubaccountCode,
            },
            paystackSplitCode: {
              from: before?.paystackSplitCode ?? null,
              to: next.paystackSplitCode,
            },
            paystackPaymentsEnabled: {
              from: before?.paystackPaymentsEnabled ?? false,
              to: next.paystackPaymentsEnabled,
            },
          },
        },
      });
      return { sections: await this.readSections(db, authCtx.schoolId) };
    });
  }

  async deleteSection(
    authCtx: AuthContext,
    section: SettlementSection,
    currentPassword: string,
    reqCtx: RequestContext,
  ): Promise<SectionSettlementSettingsDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    // Removing a section reroutes that section's money back to the
    // school-level account: same password proof as changing it.
    await assertReauthenticated(authCtx, currentPassword);
    return withTenant(authCtx.schoolId, async (db) => {
      const before = await db.schoolSettlementAccount.findUnique({
        where: { schoolId_section: { schoolId: authCtx.schoolId, section } },
      });
      if (before) {
        await db.schoolSettlementAccount.delete({ where: { id: before.id } });
        await supersedeOpenCheckouts(db, {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          ipAddress: reqCtx.ipAddress,
          via: "section-settlement-settings",
        });
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: "bank-transfer.section-settlement.delete",
            entityType: "school_settlement_account",
            entityId: section,
            ipAddress: reqCtx.ipAddress,
            metadata: {
              section,
              bankName: before.bankName,
              accountName: before.bankAccountName,
              accountNumber: before.bankAccountNumber,
              paystackSubaccountCode: before.paystackSubaccountCode,
            },
          },
        });
      }
      return { sections: await this.readSections(db, authCtx.schoolId) };
    });
  }

  private async readSections(
    db: Parameters<Parameters<typeof withTenant>[1]>[0],
    schoolId: string,
  ): Promise<SectionSettlementAccountDto[]> {
    const rows = await db.schoolSettlementAccount.findMany({ where: { schoolId } });
    const bySection = new Map(rows.map((r) => [r.section, r]));
    return SETTLEMENT_SECTIONS.map((section) => {
      const row = bySection.get(section);
      return {
        section,
        configured: !!row,
        bankName: row?.bankName ?? null,
        accountName: row?.bankAccountName ?? null,
        accountNumber: row?.bankAccountNumber ?? null,
        bankDetailsEnabled: row?.bankDetailsEnabled ?? false,
        destinationComplete: row ? completeDestination(row) !== null : false,
        paystackSubaccountCode: row?.paystackSubaccountCode ?? null,
        paystackSplitCode: row?.paystackSplitCode ?? null,
        paystackPaymentsEnabled: row?.paystackPaymentsEnabled ?? false,
      };
    });
  }

  private async read(
    db: Parameters<Parameters<typeof withTenant>[1]>[0],
    schoolId: string,
  ): Promise<BankTransferSettingsDto> {
    const school = await db.school.findUniqueOrThrow({ where: { id: schoolId }, select: SCHOOL_TRANSFER_SELECT });
    const a = evaluateAvailability(this.features, school);
    const pendingClaimCount = await db.bankTransferClaim.count({ where: { schoolId, status: "PENDING" } });
    return {
      enabled: school.directBankTransferEnabled || school.bankDetailsEnabled,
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
