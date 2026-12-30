import { z } from "zod";

// NUBAN (Nigerian Uniform Bank Account Number) is always exactly 10 digits.
// Spaces/hyphens people copy from bank apps are stripped before the check,
// so "0123 456 789" is accepted and stored as the plain 10 digits.
const accountNumberSchema = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, ""))
  .pipe(z.string().regex(/^\d{10}$/, "Account number must be 10 digits"));
const bankCodeSchema = z.string().trim().min(1, "Bank is required").max(10);

// POST /staff-bank-accounts/verify — resolves a bank code + account number to
// the bank's own record of the account holder's name, WITHOUT creating
// anything (no recipient, no DB row). The operator sees the resolved name and
// confirms it's correct before saving — CP4 plan-first D1's "verify" step.
export const verifyStaffBankAccountSchema = z.object({
  bankCode: bankCodeSchema,
  accountNumber: accountNumberSchema,
});
export type VerifyStaffBankAccountInput = z.infer<typeof verifyStaffBankAccountSchema>;

export interface VerifyBankAccountResultDto {
  accountName: string;
  bankCode: string;
  accountNumber: string;
}

// POST /staff-bank-accounts — where a staff member's salary is paid:
// bank name + 10-digit account number + name on the account (2026-12-30,
// the owner: payroll had no account-number field a school could reach).
//
// Two save paths, one row:
// - bankCode supplied: the verified path. accountName is the CLIENT-ECHOED
//   value from the verify step, not trusted as-is: the service independently
//   re-resolves the account server-side and compares, rejecting a mismatch,
//   then creates the Paystack transfer recipient.
// - no bankCode: the manual path, for schools that pay salaries from their
//   own bank app (or have no Paystack transfer setup). The typed bank name,
//   account number and account name are saved as-is, with no recipient.
//   A manual account can be read back (masked) for manual payment, but a
//   Paystack transfer refuses it until it is verified — saving is never
//   blocked on a payment provider the school may not use.
export const createStaffBankAccountSchema = z.object({
  userId: z.string().uuid(),
  bankName: z.string().trim().min(2, "Enter the bank name").max(80),
  bankCode: bankCodeSchema.optional(),
  accountNumber: accountNumberSchema,
  accountName: z.string().trim().min(2, "Enter the name on the account").max(200),
});
export type CreateStaffBankAccountInput = z.infer<typeof createStaffBankAccountSchema>;

// Read shape: the full account number never leaves the API. Only the masked
// form (last 4) is returned, matching HR pay profiles; the full number is
// used server-side only, for a verified Paystack transfer. `verified` is
// true when a Paystack recipient exists for this account.
export interface StaffBankAccountDto {
  id: string;
  schoolId: string;
  userId: string;
  bankName: string | null;
  bankCode: string | null;
  accountNumberMasked: string;
  accountName: string;
  verified: boolean;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}
