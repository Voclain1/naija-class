import { z } from "zod";

import { createStudentSchema, type PossibleDuplicateStudent } from "./create-student.dto.js";
import type { StudentDto } from "./student.dto.js";

// POST /students/bulk — the bulk add grid's one request (2026-10-12).
//
// All or nothing, per request: every row is checked first, and if any
// admission number is already taken, or repeated within the request, nothing
// is created and the 409 names each offending row by its index. The grid
// marks those rows and the admin resubmits. A blank admission number is
// assigned by SchoolKit when the school numbers automatically
// (docs/modules/admission-numbers.md).

export const MAX_BULK_STUDENTS = 200;

export const bulkCreateStudentsSchema = z
  .object({
    students: z.array(createStudentSchema.omit({ enrollment: true, creationRequestId: true, confirmDuplicate: true })).min(1).max(MAX_BULK_STUDENTS),
    // One class for the whole batch (2026-10-12): places every student in it
    // for that term, and gives per-class admission numbers their class.
    enrollment: z.object({ termId: z.string().uuid(), classArmId: z.string().uuid() }).strict().optional(),
    // #629: indexes into `students` the admin has confirmed after a
    // POSSIBLE_DUPLICATE_STUDENTS warning ("different children — add
    // anyway"). Only those rows skip the warning; any other matching row
    // still fails the whole request. Out-of-range indexes are ignored.
    confirmDuplicateRows: z.array(z.number().int().min(0)).max(MAX_BULK_STUDENTS).optional(),
  })
  .strict();

export type BulkCreateStudentsInput = z.infer<typeof bulkCreateStudentsSchema>;

/** Created students, in the order they were sent. */
export interface BulkCreateStudentsResponse {
  created: StudentDto[];
}

export const BULK_STUDENT_CONFLICT_CODE = "ADMISSION_NUMBERS_TAKEN";

/** `details` of the 409: which rows (index into `students`) and why. */
export interface BulkStudentConflictDetails {
  rows: { index: number; reason: "TAKEN" | "REPEATED_IN_REQUEST" }[];
}

/** 409 code when bulk rows match the roll or each other (#629). */
export const POSSIBLE_DUPLICATE_STUDENTS_CODE = "POSSIBLE_DUPLICATE_STUDENTS";

/**
 * `details` of the POSSIBLE_DUPLICATE_STUDENTS 409: each unconfirmed row
 * that matches, with the on-roll candidates and/or the other rows in the
 * same request it matches. Nothing was created (all-or-nothing, as with
 * ADMISSION_NUMBERS_TAKEN, which is checked first and wins).
 */
export interface BulkPossibleDuplicateDetails {
  rows: {
    index: number;
    candidates: PossibleDuplicateStudent[];
    relatedIndexes: number[];
  }[];
}
