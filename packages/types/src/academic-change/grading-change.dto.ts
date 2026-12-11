import { z } from "zod";

import { findWeightSumError } from "../grading/grading-rules.js";

// The proposal a grading-scheme change is made from. Administrators never see
// or send component keys or ids of NEW components: they name a column, give it
// a weight, and (to keep a column's identity across the change) point at the
// existing column it continues. The server generates every internal identifier.

export const gradingComponentDraftSchema = z
  .object({
    /** The column of the CURRENT scheme this one continues (keeps its history and exam-paper links). */
    continuesComponentId: z.string().uuid().optional(),
    label: z.string().trim().min(1, "Give every column a name.").max(80),
    // 0 is allowed: a column that is recorded and shown but adds nothing to the total (the columns must still add up to 100).
    weight: z.number().int().min(0).max(100),
  })
  .strict();
export type GradingComponentDraft = z.infer<typeof gradingComponentDraftSchema>;

export const GRADING_CHANGE_TARGET_TYPES = ["SCHOOL_DEFAULT", "TERMS", "ACADEMIC_YEAR"] as const;

export const gradingChangeTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("SCHOOL_DEFAULT") }).strict(),
  z.object({ type: z.literal("TERMS"), termIds: z.array(z.string().uuid()).min(1).max(30) }).strict(),
  z.object({ type: z.literal("ACADEMIC_YEAR"), academicYearId: z.string().uuid() }).strict(),
]);
export type GradingChangeTarget = z.infer<typeof gradingChangeTargetSchema>;

export const SCORE_STRATEGIES = ["PRESERVE", "MIGRATE", "ARCHIVE_AND_RESET"] as const;
export type ScoreStrategy = (typeof SCORE_STRATEGIES)[number];

export const SCORE_ROUNDING = ["HALF_UP", "FLOOR", "CEIL"] as const;
export type ScoreRounding = (typeof SCORE_ROUNDING)[number];

// PROPORTIONAL  new = old x newWeight / oldWeight (many-to-one: sum of the sources over the sum of their weights)
// DIRECT        keep the mark as typed; refused if it exceeds the new column's marks
// ARCHIVE_ONLY  the old column's scores are archived (recoverable) and not carried over
export const MAPPING_METHODS = ["PROPORTIONAL", "DIRECT", "ARCHIVE_ONLY"] as const;

export const componentMappingSchema = z
  .object({
    fromComponentId: z.string().uuid(),
    /** Index into `components`. Omit only for ARCHIVE_ONLY. */
    toComponentIndex: z.number().int().min(0).max(19).optional(),
    method: z.enum(MAPPING_METHODS),
  })
  .strict();
export type ComponentMapping = z.infer<typeof componentMappingSchema>;

export const existingScoresPlanSchema = z
  .object({
    strategy: z.enum(SCORE_STRATEGIES).default("PRESERVE"),
    /**
     * SCHOOL_DEFAULT only. Terms (that hold scores and follow the default) whose
     * scores are migrated or reset. Affected terms NOT listed stay on their
     * current scheme, untouched.
     */
    applyToTermIds: z.array(z.string().uuid()).max(30).default([]),
    mappings: z.array(componentMappingSchema).max(60).default([]),
    rounding: z.enum(SCORE_ROUNDING).default("HALF_UP"),
    /** Required when several old columns merge into one and some students lack one of them. */
    incompleteMerge: z.enum(["SKIP", "TREAT_MISSING_AS_ZERO"]).optional(),
  })
  .strict();
export type ExistingScoresPlan = z.infer<typeof existingScoresPlanSchema>;

export const gradingChangeProposalSchema = z
  .object({
    kind: z.literal("GRADING_SCHEME_CHANGE"),
    /** The revision the editor was loaded from; a different current revision means the page is stale. */
    baseRevisionId: z.string().uuid(),
    components: z.array(gradingComponentDraftSchema).min(1).max(20),
    target: gradingChangeTargetSchema,
    existingScores: existingScoresPlanSchema.default({
      strategy: "PRESERVE",
      applyToTermIds: [],
      mappings: [],
      rounding: "HALF_UP",
    }),
    /** Optional note kept with the revision. */
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const sumError = findWeightSumError(value.components.map((c) => c.weight));
    if (sumError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: sumError, path: ["components"] });
    }
    const seenLabels = new Map<string, number>();
    value.components.forEach((c, i) => {
      const key = c.label.trim().toLowerCase();
      if (seenLabels.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Two columns are both called "${c.label}". Give each column its own name.`,
          path: ["components", i, "label"],
        });
      } else seenLabels.set(key, i);
    });
    const seenContinues = new Set<string>();
    value.components.forEach((c, i) => {
      if (!c.continuesComponentId) return;
      if (seenContinues.has(c.continuesComponentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Two new columns cannot continue the same existing column.",
          path: ["components", i, "continuesComponentId"],
        });
      }
      seenContinues.add(c.continuesComponentId);
    });
  });
export type GradingChangeProposal = z.infer<typeof gradingChangeProposalSchema>;

export const previewAcademicChangeSchema = gradingChangeProposalSchema;
export type PreviewAcademicChangeInput = GradingChangeProposal;

// ---- Presets (GET /grading-scheme/presets) -----------------------------------

export interface GradingPresetDto {
  id: string;
  name: string;
  description: string;
  components: Array<{ label: string; weight: number }>;
}

export const GRADING_PRESETS: readonly GradingPresetDto[] = [
  { id: "midterm-exam-30-70", name: "Midterm Test 30 + Examination 70", description: "One midterm test and an examination.", components: [{ label: "Midterm Test", weight: 30 }, { label: "Examination", weight: 70 }] },
  { id: "ca1-ca2-exam-20-20-60", name: "CA1 20 + CA2 20 + Exam 60", description: "Two continuous assessments and an exam (the SchoolKit default).", components: [{ label: "First CA", weight: 20 }, { label: "Second CA", weight: 20 }, { label: "Exam", weight: 60 }] },
  { id: "ca-exam-40-60", name: "CA 40 + Exam 60", description: "One combined continuous assessment and an exam.", components: [{ label: "Continuous Assessment", weight: 40 }, { label: "Exam", weight: 60 }] },
  { id: "ca1-ca2-project-exam-10-10-20-60", name: "CA1 10 + CA2 10 + Project 20 + Exam 60", description: "Two short tests, a project and an exam.", components: [{ label: "First CA", weight: 10 }, { label: "Second CA", weight: 10 }, { label: "Project", weight: 20 }, { label: "Exam", weight: 60 }] },
  { id: "practical-theory-40-60", name: "Practical 40 + Theory 60", description: "Practical and theory papers.", components: [{ label: "Practical", weight: 40 }, { label: "Theory", weight: 60 }] },
  { id: "exam-only-100", name: "Examination 100", description: "A single examination carries all the marks.", components: [{ label: "Examination", weight: 100 }] },
];
