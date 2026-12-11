import { z } from "zod";

import { findWeightSumError } from "../grading/grading-rules.js";
import { componentMappingSchema, SCORE_ROUNDING, SCORE_STRATEGIES } from "./grading-change.dto.js";

// Grading overrides (Academic Flexibility 2.0, Stage 2).
//
// The school has a default scheme. An override says "for THIS scope use THAT
// revision". A scope is any combination of an academic session, a class level
// and a subject (or a term with a class level and/or subject). The most specific
// matching override wins:
//
//     subject (8) > class level (4) > term (2) > academic session (1) > school default (0)
//
// A term on its own is the existing term pin (GRADING_SCHEME_CHANGE, target TERMS).
// A session override applies to every term of the session, including terms
// created later. Resolution is by the cell: (term, class level, subject).

export const gradingOverrideScopeSchema = z
  .object({
    academicYearId: z.string().uuid().optional(),
    termId: z.string().uuid().optional(),
    classLevelId: z.string().uuid().optional(),
    subjectId: z.string().uuid().optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.academicYearId && s.termId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Choose a session or a term, not both: a term already belongs to its session.", path: ["termId"] });
    if (!s.academicYearId && !s.termId && !s.classLevelId && !s.subjectId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Choose where this applies: a session, a class level, a subject, or a term with a class level or subject. To change the whole school, change the school default.", path: [] });
    if (s.termId && !s.classLevelId && !s.subjectId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A whole term is changed by pinning the term to a scheme (Change grading scheme, for specific terms). Add a class level or a subject for an override.", path: ["termId"] });
  });
export type GradingOverrideScope = z.infer<typeof gradingOverrideScopeSchema>;

const overrideComponentSchema = z
  .object({ label: z.string().trim().min(1, "Give every column a name.").max(80), weight: z.number().int().min(0).max(100) })
  .strict();

export const gradingOverrideProposalSchema = z
  .object({
    kind: z.literal("GRADING_OVERRIDE_CHANGE"),
    action: z.enum(["SET", "REMOVE"]),
    scope: gradingOverrideScopeSchema,
    /** SET: use a revision the school already has... */
    revisionId: z.string().uuid().optional(),
    /** ...or define new columns, which become a new saved revision (not the school default). */
    components: z.array(overrideComponentSchema).min(1).max(20).optional(),
    /**
     * Required when marks already sit in cells this change would move to another
     * scheme (the preview says which, with STRATEGY_REQUIRED). Applies to exactly
     * those cells and nothing else:
     *   PRESERVE           those cells keep the scheme their marks were entered under
     *                      (a preservation override per cell, visible in the history)
     *   MIGRATE            marks move into the new columns by `mappings` (target
     *                      column index = the scheme the cells will use, in order)
     *   ARCHIVE_AND_RESET  marks and gradebook rows are archived in a snapshot and
     *                      removed, so the cells start empty on the new scheme
     * MIGRATE and ARCHIVE_AND_RESET can be undone with the snapshot restore.
     */
    existingScores: z
      .object({
        strategy: z.enum(SCORE_STRATEGIES),
        mappings: z.array(componentMappingSchema).max(60).default([]),
        rounding: z.enum(SCORE_ROUNDING).default("HALF_UP"),
        incompleteMerge: z.enum(["SKIP", "TREAT_MISSING_AS_ZERO"]).optional(),
      })
      .strict()
      .optional(),
    /**
     * Exam papers linked to a column the new scheme for their cell does not have.
     *   PRESERVE        the paper's cell keeps its current scheme (default with PRESERVE)
     *   FOLLOW_MAPPING  relinked through `existingScores.mappings`; unmapped columns unlink
     *   UNLINK          unlinked; the paper itself is kept
     */
    examPaperLinks: z.enum(["PRESERVE", "FOLLOW_MAPPING", "UNLINK"]).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.action === "SET") {
      if (!v.revisionId && !v.components) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Choose an existing scheme or define the columns to use.", path: ["components"] });
      if (v.revisionId && v.components) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Choose an existing scheme or define new columns, not both.", path: ["components"] });
      if (v.components) {
        const sumError = findWeightSumError(v.components.map((c) => c.weight));
        if (sumError) ctx.addIssue({ code: z.ZodIssueCode.custom, message: sumError, path: ["components"] });
        const seen = new Set<string>();
        v.components.forEach((c, i) => {
          const k = c.label.toLowerCase();
          if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Two columns are both called "${c.label}".`, path: ["components", i, "label"] });
          seen.add(k);
        });
      }
    }
    if (v.examPaperLinks === "FOLLOW_MAPPING" && v.existingScores?.strategy !== "MIGRATE") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Exam papers can follow the mappings only when marks are migrated.", path: ["examPaperLinks"] });
    }
    if (v.action === "SET") {
      // checked above
    } else if (v.revisionId || v.components) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Removing an override takes no scheme.", path: ["action"] });
    }
  });
export type GradingOverrideProposal = z.infer<typeof gradingOverrideProposalSchema>;

// GET /academic-changes/grading-overrides
export interface GradingOverrideDto {
  id: string;
  scope: {
    academicYearId: string | null; academicYearLabel: string | null;
    termId: string | null; termName: string | null;
    classLevelId: string | null; classLevelName: string | null;
    subjectId: string | null; subjectName: string | null;
  };
  /** 1 for the first override of this scope, then 2, 3... as it is replaced. */
  version: number;
  active: boolean;
  revisionId: string;
  revisionVersion: number;
  revisionSummary: string;
  reason: string | null;
  operationId: string | null;
  createdAt: string | Date;
  endedAt: string | Date | null;
  /** Higher beats lower when two overrides match one cell. */
  specificity: number;
}
