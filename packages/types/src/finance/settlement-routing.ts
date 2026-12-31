import { z } from "zod";

import { bankAccountNumberSchema } from "./bank-details.js";

// Section settlement routing (docs/modules/section-settlement-routing.md).
//
// A school that keeps Nursery/Primary money and Secondary money in different
// bank accounts configures one account per section. A configured section is
// authoritative for that section — parents of that section are never shown
// the school-level account instead. No section configured = the school-level
// account, exactly as before this module existed.

export const SETTLEMENT_SECTIONS = ["NURSERY_PRIMARY", "SECONDARY"] as const;
export type SettlementSection = (typeof SETTLEMENT_SECTIONS)[number];

export const settlementSectionSchema = z.enum(SETTLEMENT_SECTIONS);

export const SETTLEMENT_SECTION_LABELS: Record<SettlementSection, string> = {
  NURSERY_PRIMARY: "Nursery & Primary",
  SECONDARY: "Secondary",
};

/** Which section a class stage belongs to. Stages mirror ClassStage. */
export function settlementSectionForStage(
  stage: string | null | undefined,
): SettlementSection | null {
  switch (stage) {
    case "NURSERY":
    case "KG":
    case "PRIMARY":
      return "NURSERY_PRIMARY";
    case "JSS":
    case "SSS":
      return "SECONDARY";
    default:
      return null;
  }
}

/** One section's account as the settings screen reads it. Null fields = not set. */
export interface SectionSettlementAccountDto {
  section: SettlementSection;
  /** False when no row exists: this section uses the school-level account. */
  configured: boolean;
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  /** Show this account to parents for direct transfer. */
  bankDetailsEnabled: boolean;
  /** All three destination fields present and valid. */
  destinationComplete: boolean;
  paystackSubaccountCode: string | null;
  paystackSplitCode: string | null;
  paystackPaymentsEnabled: boolean;
}

export interface SectionSettlementSettingsDto {
  sections: SectionSettlementAccountDto[];
}

export const updateSectionSettlementSchema = z
  .object({
    bankName: z.string().trim().min(2).max(100).nullable().optional(),
    accountName: z.string().trim().min(2).max(150).nullable().optional(),
    accountNumber: bankAccountNumberSchema.nullable().optional(),
    bankDetailsEnabled: z.boolean().optional(),
    paystackSubaccountCode: z
      .string()
      .trim()
      .min(1, "subaccount code cannot be blank")
      .nullable()
      .optional(),
    paystackSplitCode: z
      .string()
      .trim()
      .min(1, "split code cannot be blank")
      .nullable()
      .optional(),
    paystackPaymentsEnabled: z.boolean().optional(),
    /** Required when the destination or Paystack routing would change. */
    currentPassword: z.string().min(1).max(200).optional(),
  })
  .strict();

export type UpdateSectionSettlementInput = z.infer<
  typeof updateSectionSettlementSchema
>;

export const deleteSectionSettlementSchema = z
  .object({
    /** Removing a section reroutes that section's money: prove it is you. */
    currentPassword: z.string().min(1).max(200),
  })
  .strict();

export type DeleteSectionSettlementInput = z.infer<
  typeof deleteSectionSettlementSchema
>;
