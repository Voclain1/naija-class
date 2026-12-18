import { z } from "zod";

export const createFeeItemSchema = z
  .object({
    categoryId: z.string().uuid(),
    name: z.string().min(1, "Name is required").max(200),
    // Stored in kobo (Int). Must be a positive whole number — never a float.
    amount: z.number().int("Amount must be a whole number of kobo").positive("Amount must be positive"),
    classLevelId: z.string().uuid().optional(),
    classArmId: z.string().uuid().optional(),
    termId: z.string().uuid().optional(),
    academicYearId: z.string().uuid().optional(),
  })
  .refine((data) => !data.classArmId || !!data.classLevelId, {
    message: "classArmId cannot be set without classLevelId (an arm is always a child of a level)",
    path: ["classArmId"],
  });

export type CreateFeeItemInput = z.infer<typeof createFeeItemSchema>;

export const updateFeeItemSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    amount: z.number().int().positive().optional(),
    classLevelId: z.string().uuid().nullable().optional(),
    classArmId: z.string().uuid().nullable().optional(),
    termId: z.string().uuid().nullable().optional(),
    academicYearId: z.string().uuid().nullable().optional(),
    active: z.boolean().optional(),
  })
  .refine(
    (data) => {
      // Reject the explicitly-inconsistent case where classArmId is being set
      // to a non-null value while classLevelId is being explicitly cleared.
      // Full post-merge validation (arm vs existing level) is done in the service.
      if (data.classArmId !== undefined && data.classArmId !== null) {
        if (data.classLevelId === null) return false;
      }
      return true;
    },
    {
      message: "classArmId cannot remain set when classLevelId is being cleared",
      path: ["classArmId"],
    },
  );

export type UpdateFeeItemInput = z.infer<typeof updateFeeItemSchema>;

export interface FeeItemDto {
  id: string;
  schoolId: string;
  categoryId: string;
  name: string;
  // Kobo (Int). Display layer converts to naira — never formatted here.
  amount: number;
  classLevelId: string | null;
  classArmId: string | null;
  termId: string | null;
  academicYearId: string | null;
  active: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Band pricing (#634) — one fee for a whole stage (e.g. all of Primary)
// ---------------------------------------------------------------------------

/** Stages a band can cover; mirrors ClassStage / CLASS_STAGE_VALUES. */
export const feeBandStageValues = ["NURSERY", "KG", "PRIMARY", "JSS", "SSS"] as const;
export type FeeBandStage = (typeof feeBandStageValues)[number];

/**
 * Create the same fee for every active class level in a stage. There is no
 * band column and no migration: the server writes one ordinary fee item per
 * level in a single transaction, so invoice generation, snapshots and
 * discounts behave exactly as they do for hand-created per-level fees.
 * Amount is kobo (Int), validated here and never computed in the frontend.
 */
export const createFeeBandSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().min(1, "Name is required").max(200),
  amount: z.number().int("Amount must be a whole number of kobo").positive("Amount must be positive"),
  stage: z.enum(feeBandStageValues),
  termId: z.string().uuid().optional(),
  academicYearId: z.string().uuid().optional(),
});
export type CreateFeeBandInput = z.infer<typeof createFeeBandSchema>;

export interface FeeBandSkippedDto {
  classLevelId: string;
  levelName: string;
  /** Plain words: why this level got no new fee (never a raw code). */
  reason: string;
}

export interface CreateFeeBandResponseDto {
  stage: FeeBandStage;
  created: FeeItemDto[];
  skipped: FeeBandSkippedDto[];
}
