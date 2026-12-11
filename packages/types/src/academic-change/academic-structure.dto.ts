import { z } from "zod";

// Reviewed changes to the academic structure (Academic Flexibility 2.0, Stage 3).
//
// Each kind below goes through the same preview -> confirm -> execute rail as a
// grading change. None of them deletes or rewrites a mark: they move, archive,
// restore or (only when nothing depends on it) remove structure, and say what
// would be affected before anyone confirms.
//
//   ENROLMENT_REASSIGN  move students from one class arm to another for one term
//   STRUCTURE_ARCHIVE   archive or restore a class arm or a subject (kept, hidden from new work)
//   TERM_SET_CURRENT    make a past (or future) term the current one, reopening it for work
//   STRUCTURE_REMOVE    remove a class arm, subject, class-subject link, term or session,
//                       only when nothing depends on it; otherwise says what to do instead

const id = z.string().uuid();

export const enrolmentReassignProposalSchema = z
  .object({
    kind: z.literal("ENROLMENT_REASSIGN"),
    termId: id,
    fromClassArmId: id,
    toClassArmId: id,
    /** The students to move. Omit to move everyone enrolled in the source arm for the term. */
    studentIds: z.array(id).min(1).max(500).optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict()
  .refine((p) => p.fromClassArmId !== p.toClassArmId, { message: "Choose a different class arm to move the students into.", path: ["toClassArmId"] });
export type EnrolmentReassignProposal = z.infer<typeof enrolmentReassignProposalSchema>;

export const STRUCTURE_ARCHIVE_TARGETS = ["CLASS_ARM", "SUBJECT"] as const;
export const structureArchiveProposalSchema = z
  .object({
    kind: z.literal("STRUCTURE_ARCHIVE"),
    target: z.enum(STRUCTURE_ARCHIVE_TARGETS),
    targetId: id,
    action: z.enum(["ARCHIVE", "RESTORE"]),
  })
  .strict();
export type StructureArchiveProposal = z.infer<typeof structureArchiveProposalSchema>;

export const termSetCurrentProposalSchema = z
  .object({ kind: z.literal("TERM_SET_CURRENT"), termId: id })
  .strict();
export type TermSetCurrentProposal = z.infer<typeof termSetCurrentProposalSchema>;

export const STRUCTURE_REMOVE_TARGETS = ["CLASS_ARM", "SUBJECT", "CLASS_SUBJECT", "TERM", "ACADEMIC_YEAR"] as const;
export type StructureRemoveTarget = (typeof STRUCTURE_REMOVE_TARGETS)[number];
export const structureRemoveProposalSchema = z
  .object({
    kind: z.literal("STRUCTURE_REMOVE"),
    target: z.enum(STRUCTURE_REMOVE_TARGETS),
    /** For CLASS_SUBJECT this is the link's id (class_subjects.id). */
    targetId: id,
  })
  .strict();
export type StructureRemoveProposal = z.infer<typeof structureRemoveProposalSchema>;

export type AcademicStructureProposal =
  | EnrolmentReassignProposal
  | StructureArchiveProposal
  | TermSetCurrentProposal
  | StructureRemoveProposal;
