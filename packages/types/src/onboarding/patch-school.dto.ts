import { z } from "zod";
import { reportCardDesignSchema } from "../report-cards/report-profile.js";

import { bankAccountNumberSchema } from "../finance/bank-details.js";

import { onboardingStep1Schema } from "./step1-basics.dto.js";
import { onboardingStep2Schema } from "./step2-branding.dto.js";
import { schoolModulePreferencesSchema } from "./school-modules.js";

// PATCH /schools/me — partial update of basics + branding by owner/admin.
// Distinct from the wizard's step endpoints: PATCH is the everyday "edit
// school details" path, accessible after onboarding (and during, via the
// wizard's go-back-to-edit affordance). It does NOT touch onboarding_step
// or status — those are wizard-only state transitions.
//
// We compose by merging the step 1 and step 2 schemas and calling
// .partial() so the caller can update any subset. .strict() so a typo
// (`primary_color` vs `primaryColor`) is a 400 rather than a silent no-op.
//
// At least one field is required — sending {} would still pass the merged
// partial — so we tack a refine on the bottom.
// School-level settings editable via the same PATCH (Phase 2 / Slice 8 adds the
// subject-attendance opt-in here rather than a new endpoint — same owner/admin
// gate, same school.update audit). Paystack subaccount routing (compressed
// plan-first, 2026-07-31) follows the same pattern. paystackSubaccountCode is
// nullable so a school can clear a previously-pasted code; the "enabling
// requires a code" rule is a cross-field check the schema can't express, so
// it lives in SchoolsService.patchMe instead.
const schoolSettingsSchema = z.object({
  reportCardDesign: reportCardDesignSchema,
  subjectAttendanceEnabled: z.boolean(),
  // Class position (Phase 8 / CP6a, §20.1, D47/D51). Two switches, deliberately:
  // what families see in the portal and app, and what the printed report card
  // carries. The first defaults OFF, the second ON.
  positionVisibleToFamilies: z.boolean(),
  positionOnReportCardPdf: z.boolean(),
  resultWorkflowMode: z.enum(["SIMPLE", "CONTROLLED"]),
  // Phase 9 / CP1.2 — the chronic-absence line on the Attendance report, as a
  // whole percent (docs/modules/phase-9.md §8 CP1-D5). Mirrors the column's
  // CHECK (50–100).
  chronicAbsenceThreshold: z.number().int().min(50).max(100),
  paystackSubaccountCode: z.string().trim().min(1, "subaccount code cannot be blank").nullable(),
  paystackPaymentsEnabled: z.boolean(),
  // Direct bank transfer (2026-09-11). All nullable so a school can clear what
  // it previously entered.
  //
  // The account number is validated as a NUBAN — exactly ten digits — rather
  // than accepted as free text. This is the one field where being strict costs
  // a school nothing and being lax costs a parent their money: a typo'd
  // account number is a transfer to a stranger, and nothing downstream can
  // detect that for them.
  bankName: z.string().trim().min(1, "bank name cannot be blank").nullable(),
  bankAccountName: z.string().trim().min(1, "account name cannot be blank").nullable(),
  bankAccountNumber: bankAccountNumberSchema.nullable(),
  bankDetailsEnabled: z.boolean(),
  // Re-authentication for a CHANGE of where parents are told to pay (2026-12-01,
  // docs/direct-bank-transfer-api.md): required whenever bankName,
  // bankAccountName or bankAccountNumber would differ from what is stored,
  // otherwise 403 REAUTHENTICATION_REQUIRED. Never stored, never audited.
  currentPassword: z.string().min(1).max(200),
  modulePreferences: schoolModulePreferencesSchema,
});

export const patchSchoolSchema = onboardingStep1Schema
  .merge(onboardingStep2Schema)
  .merge(schoolSettingsSchema)
  .partial()
  .strict()
  .refine((data) => Object.keys(data).filter((key) => key !== "currentPassword").length > 0, {
    message: "at least one field is required",
  });

export type PatchSchoolInput = z.infer<typeof patchSchoolSchema>;
