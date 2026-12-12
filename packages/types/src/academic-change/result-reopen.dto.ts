import { z } from "zod";

// Reopening results for one class arm and term (Academic Flexibility 2.0, Stage 2).
//
//   target "DRAFT"              take every card back to DRAFT so marks can be corrected
//                               and the arm rebuilt, recalculated and walked through
//                               review and release again (the owner's "reopen").
//   target "PRINCIPAL_APPROVED" withdraw a release only ("unpublish"): families stop
//                               seeing the cards, the approval stays, and the arm can be
//                               released again or reopened further.
//
// Either way the version that was held is kept whole in report_card_revisions and the
// card moves on to its next revision; an issued version is never overwritten.
export const RESULT_REOPEN_TARGETS = ["DRAFT", "PRINCIPAL_APPROVED"] as const;
export type ResultReopenTarget = (typeof RESULT_REOPEN_TARGETS)[number];

export const resultReopenProposalSchema = z
  .object({
    kind: z.literal("RESULT_REOPEN"),
    termId: z.string().uuid(),
    classArmId: z.string().uuid(),
    target: z.enum(RESULT_REOPEN_TARGETS).default("DRAFT"),
    note: z.string().trim().max(300).optional(),
  })
  .strict();
export type ResultReopenProposal = z.infer<typeof resultReopenProposalSchema>;

/** How a card's version is described. Counts and labels only. */
export type ReportCardVersionState = "CURRENT" | "SUPERSEDED";

export interface ReportCardVersionDto {
  revisionNumber: number;
  state: ReportCardVersionState;
  status: string;
  /** Families could see this version (it had been released). */
  issued: boolean;
  archivedAt: string | null;
  reason: string | null;
  operationId: string | null;
}

export interface ReportCardRevisionHistoryDto {
  reportCardId: string;
  currentRevision: number;
  versions: ReportCardVersionDto[];
}
