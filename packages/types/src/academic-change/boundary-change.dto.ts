import { z } from "zod";

import { findBoundaryTilingError } from "../grading/grading-rules.js";
import { gradingChangeTargetSchema } from "./grading-change.dto.js";

// Letter-grade bands are versioned like grading columns: a change creates the
// next immutable boundary set. Terms that already hold results keep the set they
// were graded under unless the administrator chooses to recalculate them.

export const boundaryDraftSchema = z
  .object({
    letter: z.string().trim().min(1).max(8),
    minScore: z.number().int().min(0).max(100),
    maxScore: z.number().int().min(0).max(100),
    remark: z.string().trim().max(80).nullish(),
  })
  .strict();
export type BoundaryDraft = z.infer<typeof boundaryDraftSchema>;

export const BOUNDARY_STRATEGIES = ["PRESERVE", "RECALCULATE"] as const;
export type BoundaryStrategy = (typeof BOUNDARY_STRATEGIES)[number];

export const boundaryExistingResultsSchema = z
  .object({
    strategy: z.enum(BOUNDARY_STRATEGIES).default("PRESERVE"),
    /** RECALCULATE only: terms whose stored grades are recalculated from their (unchanged) totals. */
    applyToTermIds: z.array(z.string().uuid()).max(60).default([]),
  })
  .strict();

export const gradeBoundaryChangeProposalSchema = z
  .object({
    kind: z.literal("GRADE_BOUNDARY_CHANGE"),
    /** The boundary set the editor was loaded from. */
    baseBoundarySetId: z.string().uuid(),
    boundaries: z.array(boundaryDraftSchema).min(1).max(20),
    target: gradingChangeTargetSchema,
    existingResults: boundaryExistingResultsSchema.default({ strategy: "PRESERVE", applyToTermIds: [] }),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const error = findBoundaryTilingError(value.boundaries);
    if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error, path: ["boundaries"] });
    const seen = new Set<string>();
    value.boundaries.forEach((b, i) => {
      const k = b.letter.toLowerCase();
      if (seen.has(k)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `The grade "${b.letter}" appears twice.`, path: ["boundaries", i, "letter"] });
      seen.add(k);
    });
  });
export type GradeBoundaryChangeProposal = z.infer<typeof gradeBoundaryChangeProposalSchema>;

// ---- The proposals every kind of change accepts ---------------------------------

import { gradingChangeProposalSchema, type GradingChangeProposal } from "./grading-change.dto.js";
import { gradingOverrideProposalSchema, type GradingOverrideProposal } from "./grading-override.dto.js";
import { enrolmentReassignProposalSchema, structureArchiveProposalSchema, structureRemoveProposalSchema, termSetCurrentProposalSchema, type AcademicStructureProposal } from "./academic-structure.dto.js";
import { resultReopenProposalSchema, type ResultReopenProposal } from "./result-reopen.dto.js";

export type AcademicChangeProposal = GradingChangeProposal | GradeBoundaryChangeProposal | ResultReopenProposal | GradingOverrideProposal | AcademicStructureProposal;

/** `kind` selects the schema; each schema validates the rest. */
export function parseAcademicChangeProposal(
  raw: unknown,
): { ok: true; value: AcademicChangeProposal } | { ok: false; issues: Array<{ path: Array<string | number>; code: string; message: string }>; message: string } {
  const kind = (raw as { kind?: unknown } | null)?.kind;
  const schema = kind === "GRADING_SCHEME_CHANGE" ? gradingChangeProposalSchema : kind === "GRADE_BOUNDARY_CHANGE" ? gradeBoundaryChangeProposalSchema : kind === "RESULT_REOPEN" ? resultReopenProposalSchema : kind === "GRADING_OVERRIDE_CHANGE" ? gradingOverrideProposalSchema : kind === "ENROLMENT_REASSIGN" ? enrolmentReassignProposalSchema : kind === "STRUCTURE_ARCHIVE" ? structureArchiveProposalSchema : kind === "TERM_SET_CURRENT" ? termSetCurrentProposalSchema : kind === "STRUCTURE_REMOVE" ? structureRemoveProposalSchema : null;
  if (!schema) return { ok: false, message: "Choose what kind of change this is.", issues: [{ path: ["kind"], code: "unknown_kind", message: "Unknown change kind." }] };
  const parsed = schema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data as AcademicChangeProposal };
  return { ok: false, message: parsed.error.issues[0]?.message ?? "That change is not valid.", issues: parsed.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })) };
}
