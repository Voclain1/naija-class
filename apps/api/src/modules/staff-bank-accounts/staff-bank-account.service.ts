import { Injectable } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  type CreateStaffBankAccountInput,
  type StaffBankAccountDto,
  type VerifyBankAccountResultDto,
  type VerifyStaffBankAccountInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";

interface RequestContext {
  ipAddress: string | null;
}

const AUDIT = {
  create: "staff-bank-account.create",
  deactivate: "staff-bank-account.deactivate",
} as const;

const STAFF_BANK_ACCOUNT_SELECT = {
  id: true,
  schoolId: true,
  userId: true,
  bankName: true,
  bankCode: true,
  accountNumber: true,
  accountName: true,
  paystackRecipientCode: true,
  active: true,
  createdAt: true,
  updatedAt: true,
} as const;

type StaffBankAccountRow = {
  id: string;
  schoolId: string;
  userId: string;
  bankName: string | null;
  bankCode: string | null;
  accountNumber: string;
  accountName: string;
  paystackRecipientCode: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
};

// The full account number never leaves the API — masked to the last 4,
// the same discipline as HR pay profiles (maskSecret there).
function toDto(row: StaffBankAccountRow): StaffBankAccountDto {
  return {
    id: row.id,
    schoolId: row.schoolId,
    userId: row.userId,
    bankName: row.bankName,
    bankCode: row.bankCode,
    accountNumberMasked: `••••${row.accountNumber.slice(-4)}`,
    accountName: row.accountName,
    verified: row.paystackRecipientCode !== null,
    active: row.active,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Case/whitespace-insensitive compare — Paystack's resolved name shouldn't
// vary between calls, but this avoids a false-positive mismatch on the
// server-side re-check (D1) over incidental casing differences.
function namesMatch(a: string, b: string): boolean {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

@Injectable()
export class StaffBankAccountService {
  constructor(private readonly paystack: PaystackService) {}

  // POST /staff-bank-accounts/verify — read-only preview, no DB row, no
  // Paystack recipient created (CP4 plan-first D1/D2). The operator sees
  // Paystack's own resolved account name and confirms it before saving.
  async verify(dto: VerifyStaffBankAccountInput): Promise<VerifyBankAccountResultDto> {
    const resolved = await this.paystack.resolveAccount(dto.accountNumber, dto.bankCode);
    return {
      accountName: resolved.account_name,
      bankCode: dto.bankCode,
      accountNumber: dto.accountNumber,
    };
  }

  // userId has no DB-level FK (plain FK convention — see the schema.prisma
  // header comment on StaffBankAccount), so this pre-check is the ONLY thing
  // standing between a create and a silently dangling user reference.
  private async assertUserExists(db: PrismaClient, schoolId: string, userId: string): Promise<void> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, schoolId: true },
    });
    if (!user || user.schoolId !== schoolId) {
      throw new NotFoundError("Staff member not found.");
    }
  }

  // POST /staff-bank-accounts — two paths (see the DTO):
  // - bankCode supplied (verified): "saving without verification is not
  //   allowed" (D1) is enforced by never trusting the client-echoed
  //   accountName: this independently re-resolves the account via Paystack
  //   and compares, then creates the transfer recipient.
  // - no bankCode (manual, 2026-12-30): bank name + account number +
  //   account name are saved as typed, recipient left null. Schools paying
  //   from their own bank app are not blocked on Paystack; the transfer
  //   path refuses an unverified account instead.
  //
  // Upsert, not create-or-reject: one row per (schoolId, userId) is
  // "current bank details," not a history table (schema.prisma header). A
  // staff member changing banks goes through the exact same save flow as
  // the first-time save and the row is updated in place. Saving manually
  // over a verified account clears the recipient — the old recipient
  // points at the old account and must never receive the new salary.
  async create(
    authCtx: AuthContext,
    dto: CreateStaffBankAccountInput,
    reqCtx: RequestContext,
  ): Promise<StaffBankAccountDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      await this.assertUserExists(db, authCtx.schoolId, dto.userId);

      let accountName = dto.accountName;
      let paystackRecipientCode: string | null = null;
      if (dto.bankCode) {
        const resolved = await this.paystack.resolveAccount(dto.accountNumber, dto.bankCode);
        if (!namesMatch(resolved.account_name, dto.accountName)) {
          throw new ConflictError(
            "ACCOUNT_VERIFICATION_MISMATCH",
            "The resolved account name no longer matches what was verified — please verify again before saving.",
          );
        }
        const recipient = await this.paystack.createTransferRecipient({
          name: resolved.account_name,
          accountNumber: dto.accountNumber,
          bankCode: dto.bankCode,
        });
        accountName = resolved.account_name;
        paystackRecipientCode = recipient.recipient_code;
      }

      const data = {
        bankName: dto.bankName,
        bankCode: dto.bankCode ?? null,
        accountNumber: dto.accountNumber,
        accountName,
        paystackRecipientCode,
        active: true,
      };
      const saved = await db.staffBankAccount.upsert({
        where: { schoolId_userId: { schoolId: authCtx.schoolId, userId: dto.userId } },
        create: { schoolId: authCtx.schoolId, userId: dto.userId, ...data },
        update: data,
        select: STAFF_BANK_ACCOUNT_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.create,
          entityType: "staff_bank_account",
          entityId: saved.id,
          ipAddress: reqCtx.ipAddress,
          // accountNumber intentionally NOT in metadata — sensitive financial
          // PII, same discipline as BVN. Masked last-4 only.
          metadata: {
            staffUserId: dto.userId,
            accountNumberLast4: dto.accountNumber.slice(-4),
            verified: paystackRecipientCode !== null,
          },
        },
      });

      return toDto(saved);
    });
  }

  // Every staff bank account in the school, masked — the Finance Payroll
  // screen shows who has an account on file (and who does not) without a
  // request per person. Owner/admin only at the controller.
  async list(authCtx: AuthContext): Promise<StaffBankAccountDto[]> {
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.staffBankAccount.findMany({
        where: { schoolId: authCtx.schoolId },
        select: STAFF_BANK_ACCOUNT_SELECT,
      });
      return rows.map(toDto);
    });
  }

  async findByUser(authCtx: AuthContext, userId: string): Promise<StaffBankAccountDto | null> {
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.staffBankAccount.findUnique({
        where: { schoolId_userId: { schoolId: authCtx.schoolId, userId } },
        select: STAFF_BANK_ACCOUNT_SELECT,
      });
      return row ? toDto(row) : null;
    });
  }

  async deactivate(authCtx: AuthContext, id: string, reqCtx: RequestContext): Promise<void> {
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.staffBankAccount.findUnique({ where: { id }, select: { id: true } });
      if (!existing) throw new NotFoundError("Bank account not found.");

      await db.staffBankAccount.update({ where: { id }, data: { active: false } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.deactivate,
          entityType: "staff_bank_account",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {},
        },
      });
    });
  }
}
