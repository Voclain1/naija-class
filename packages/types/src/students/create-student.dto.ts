import { z } from "zod";

import { guardianFieldsSchema } from "../guardians/create-guardian.dto.js";
import { admissionHealthSchema } from "../health/health.dto.js";
import type { StudentStatusDto } from "./student.dto.js";

// POST /students — single-create. Flat body; nested guardians arrive in
// slice 5. Required fields per phase-1.md: admissionNumber, firstName,
// lastName, dateOfBirth, gender. Every other field is optional.
//
// `dateOfBirth` accepts ISO date strings (YYYY-MM-DD) OR full ISO
// timestamps; coerced to Date because the DB column is DATE. `admittedAt`
// is an event-moment (defaults to now() if omitted) — full timestamp.
//
// `phone`, `email`, `photoUrl` are stored as-given in Phase 1 (no
// normalisation; Phase 4 communications will canonicalise). `admissionNumber`
// is free-text required-unique-per-school.
// Placement names an arm OR a level. Arms are optional extras — every
// level has a seeded default arm, so a level alone is enough and the
// server resolves (or creates) that default. Exactly one of the two.
export const studentPlacementSchema = z
  .object({
    // Optional (2026-12-30 auto-enrol): naming a class is enough — the
    // server enrols into the school's current term. An explicit termId is
    // still honoured for next-term admissions and backfill.
    termId: z.string().uuid().optional(),
    classArmId: z.string().uuid().optional(),
    classLevelId: z.string().uuid().optional(),
  })
  .strict()
  .refine((v) => Boolean(v.classArmId) !== Boolean(v.classLevelId), {
    message: "Choose a class.",
  });
export type StudentPlacementInput = z.infer<typeof studentPlacementSchema>;

export const createStudentSchema = z
  .object({
    // Optional since 2026-10-12: left out, a school on automatic numbering
    // gets the next number (docs/modules/admission-numbers.md); a school that
    // types its numbers is refused with ADMISSION_NUMBER_REQUIRED.
    admissionNumber: z.string().trim().min(1).max(40).optional(),
    firstName: z.string().trim().min(1).max(60),
    middleName: z.string().trim().min(1).max(60).nullable().optional(),
    lastName: z.string().trim().min(1).max(60),
    // Optional since parent completion (2026-12-27): a name+class+gender
    // import (or a front desk that has not been told yet) creates the child
    // with dateOfBirth null + dateOfBirthUnknown true, and a parent/admin
    // supplies it later. The flag is derived server-side from whether a
    // date was supplied, so the two can never disagree on the record.
    dateOfBirth: z.coerce.date().nullable().optional(),
    dateOfBirthUnknown: z.boolean().optional(),
    gender: z.enum(["MALE", "FEMALE", "OTHER"]),
    photoUrl: z.string().trim().url().max(500).nullable().optional(),
    address: z.string().trim().min(1).max(500).nullable().optional(),
    phone: z.string().trim().min(1).max(30).nullable().optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    religion: z.string().trim().min(1).max(40).nullable().optional(),
    stateOfOrigin: z.string().trim().min(1).max(40).nullable().optional(),
    nationality: z.string().trim().min(1).max(40).optional(),
    admittedAt: z.coerce.date().optional(),
    notes: z.string().trim().min(1).max(2000).nullable().optional(),
    // One key per single-student form. Reused when the browser retries after
    // a lost response so the server can return the original record.
    creationRequestId: z.string().uuid().optional(),
    // #629: set only when resubmitting after a POSSIBLE_DUPLICATE_STUDENT
    // warning, to say "a different child — create anyway". Absent/false
    // means warn. Single-create only: bulk rows and intake rows omit it
    // (bulk confirms per row via `confirmDuplicateRows` instead).
    confirmDuplicate: z.boolean().optional(),
    // #630: guardian captured at admission (optional, so admission is never
    // blocked). Created/linked as the primary guardian in the same
    // transaction as the student. Bulk rows carry the same shape.
    guardian: guardianFieldsSchema
      .extend({ isPrimary: z.boolean().optional() })
      .strict()
      .optional(),
    // #630: optional health section at admission. Stored on the tenant
    // health_profiles record (owner/admin/health-officer only), never on
    // the student row, and audited by field name only.
    health: admissionHealthSchema.optional(),

    /**
     * Place the student in a class in the same breath as creating them.
     *
     * OPTIONAL AT THE API, REQUIRED-CHOICE IN THE UI, and the difference is
     * deliberate. A school mid-admission legitimately holds students who are
     * not yet placed — `student-import-enrollment.md` D5 protects exactly that
     * state for the CSV path, and making this mandatory here would remove it
     * from the single-student path while leaving it available in bulk. What
     * the FORM does is force an explicit answer (an arm, or "place later"), so
     * nothing is guessed on the admin's behalf.
     *
     * There is deliberately NO pre-selected class. The 2026-08-25 carry-over
     * incident was a pre-ticked default enrolling every student at a
     * newly-onboarded school into one arm. The TERM is different (2026-12-30
     * auto-enrol): once the admin has chosen a class, requiring a second,
     * separate enrolment step is what left roster students invisible to every
     * class screen. So a class with no term enrols into the current term,
     * shown labelled in the form; an explicit termId still wins.
     */
    enrollment: studentPlacementSchema.optional(),
  })
  .strict();

export type CreateStudentInput = z.infer<typeof createStudentSchema>;

/** 409 code when a create matches a student already on the roll (#629). */
export const POSSIBLE_DUPLICATE_STUDENT_CODE = "POSSIBLE_DUPLICATE_STUDENT";

/**
 * One existing student a create might be duplicating: same first name, last
 * name (case/accents/spacing ignored) and date of birth. Deliberately
 * minimal — enough to recognise the child and open their record, nothing
 * else. Any status counts: a withdrawn or graduated namesake is still the
 * record the admin may be re-adding by mistake.
 */
export interface PossibleDuplicateStudent {
  id: string;
  admissionNumber: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  /** Calendar date, YYYY-MM-DD; null when the existing record's is unknown. */
  dateOfBirth: string | null;
  status: StudentStatusDto;
}

/** `details` of the POSSIBLE_DUPLICATE_STUDENT 409. Nothing was created. */
export interface PossibleDuplicateStudentDetails {
  candidates: PossibleDuplicateStudent[];
}
