// Smart Student Import — camera-captured register extraction.
//
// See docs/modules/smart-student-import.md. An admin photographs a class
// register; the model transcribes it; the admin reviews and edits every row;
// only then is anything written to `students`.
//
// WHERE THIS SITS RELATIVE TO THE CSV IMPORT (D4): the scan does NOT get its
// own commit pipeline. Extraction produces rows in the same shape
// parseStudentImportRow produces from a CSV, they land in the same
// ImportJob.previewSnapshot, and they commit through the same
// commitStudentRow worker — the same validation, the same dedup, the same
// class-arm resolution, the same audit action. The only step that does not
// apply is column mapping, because the model already mapped the fields; that
// IS the feature.
//
// So the types below cover exactly two things the CSV path has no equivalent
// for: what the model returns (raw, nullable, with legibility flags), and
// what the admin sends back after reviewing it.

import { z } from "zod";

// ---------------------------------------------------------------------------
// 1. What the model returns.
//
// Mirrors STUDENT_LIST_EXTRACTION_SCHEMA in packages/ai. Every field is
// nullable — including the three the import pipeline treats as required —
// because "could not read the admission number" is a real outcome that has
// to round-trip to the review grid as an empty, flagged cell. Refusing to
// represent it would force the model to choose between inventing a value and
// dropping the row, and it would choose one of those (D6).
//
// This schema is applied to the MODEL's output, so it is a trust boundary as
// much as a type: structured outputs make a shape violation unlikely, not
// impossible, and a malformed extraction must fail loudly here rather than
// halfway through building a preview.

// Upper bound on rows accepted from one page. A register page does not hold
// 200 names; a response claiming it does means the model looped or
// hallucinated a continuation, and truncating silently would hide that. The
// cap is generous enough that no real page hits it.
//
// Declared before the schemas that reference it, not after: these are module-
// scope `const`s evaluated at import time, so a forward reference here is a
// TDZ ReferenceError on load rather than a type error tsc would catch.
export const MAX_ROWS_PER_SCAN = 120;

/** The beta (2026-10-24): the admin's optional answer to "How did the scan do?". */
export const SCAN_RATINGS = ["GOOD", "SOME_MISTAKES", "MANY_MISTAKES"] as const;
export type ScanRating = (typeof SCAN_RATINGS)[number];
export const SCAN_RATING_LABELS: Record<ScanRating, string> = {
  GOOD: "Good",
  SOME_MISTAKES: "A few mistakes",
  MANY_MISTAKES: "Many mistakes",
};

export const extractedStudentRowSchema = z
  .object({
    admissionNumber: z.string().trim().max(40).nullable(),
    firstName: z.string().trim().max(60).nullable(),
    middleName: z.string().trim().max(60).nullable(),
    lastName: z.string().trim().max(60).nullable(),
    // Strict YYYY-MM-DD — the prompt instructs the model to normalise to it,
    // and an ambiguous written date is returned as null + flagged rather
    // than converted (D6). Validated as a STRING here, not coerced to Date:
    // the value travels to the browser as JSON and back, and a Date would
    // serialise to an ISO instant, reintroducing exactly the "midnight in
    // which zone?" trap CLAUDE.md's @db.Date convention exists to avoid.
    dateOfBirth: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "date of birth must be YYYY-MM-DD")
      .nullable(),
    gender: z.enum(["MALE", "FEMALE", "OTHER"]).nullable(),
    classArm: z.string().trim().max(60).nullable(),
    guardianName: z.string().trim().max(120).nullable(),
    guardianPhone: z.string().trim().max(30).nullable(),
    // Fields that are PRESENT on the page but could not be read. Distinct
    // from a null value, which means "absent from the page" — the difference
    // is what tells the admin whether a cell needs their eyes or is simply
    // not something this register records.
    unreadableFields: z.array(z.string().max(40)).max(20),
  })
  .strict();
export type ExtractedStudentRow = z.infer<typeof extractedStudentRowSchema>;

export const studentListExtractionSchema = z
  .object({
    rows: z.array(extractedStudentRowSchema).max(MAX_ROWS_PER_SCAN),
    pageNotes: z.string().max(500).nullable(),
  })
  .strict();
export type StudentListExtraction = z.infer<typeof studentListExtractionSchema>;

// ---------------------------------------------------------------------------
// 2. Upload constraints.
//
// 10 MB matches the Claude API's own per-image base64 ceiling, so a file
// that passes here cannot fail at the API for size. Anything larger is a
// user-experience problem (a slow upload over Nigerian mobile data) long
// before it is a technical one.
export const SCAN_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

// JPEG, PNG and WebP only. GIF is technically accepted by the API but there
// is no camera on earth that produces one, and every format admitted here is
// a format the dimension decoder has to handle.
export const SCAN_ACCEPTED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type ScanMimeType = (typeof SCAN_ACCEPTED_MIME_TYPES)[number];

// ---------------------------------------------------------------------------
// 3. What the admin sends back after reviewing (D4 — the human gate).
//
// The reviewed rows are the AUTHORITATIVE input to the commit, not the
// extracted ones: the admin has by then corrected names, filled unreadable
// cells and deleted rows that were not students. The server re-validates
// every field from scratch against studentImportRowSchema rather than
// trusting anything it produced earlier in the flow — the extraction is a
// draft, and a draft the client has been editing is not a source of truth.
//
// Note there is no `unreadableFields` here. Legibility is a property of the
// extraction, not of the confirmed record; once a human has looked at a cell
// and accepted or corrected it, how hard it was to read stops mattering.
export const reviewedStudentRowSchema = z
  .object({
    // Echoed back so a per-row commit error can be reported against the row
    // the admin is looking at, rather than against an index that shifts when
    // they delete a row mid-review.
    rowNumber: z.number().int().min(1),
    // Blank = SchoolKit numbers it, for a school on automatic numbering
    // (docs/modules/admission-numbers.md slice 2); otherwise the commit
    // reports the row.
    admissionNumber: z.string().trim().max(40).optional(),
    firstName: z.string().trim().min(1, "first name required").max(60),
    middleName: z.string().trim().max(60).optional(),
    lastName: z.string().trim().min(1, "last name required").max(60),
    dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date of birth must be YYYY-MM-DD"),
    gender: z.enum(["MALE", "FEMALE", "OTHER"]),
    classArm: z.string().trim().max(60).optional(),
  })
  .strict();
export type ReviewedStudentRow = z.infer<typeof reviewedStudentRowSchema>;

export const commitScanSchema = z
  .object({
    rows: z.array(reviewedStudentRowSchema).min(1, "at least one row required").max(MAX_ROWS_PER_SCAN),
    // The beta's required tick (2026-10-24): "I have checked these rows
    // against the register." Checked by the server too, so no client can
    // save a scan without it.
    checked: z.literal(true, { errorMap: () => ({ message: "Tick that you have checked the rows against the register." }) }),
    // "How did the scan do?" Optional.
    rating: z.enum(SCAN_RATINGS).optional(),
    // Same option the CSV mapping step offers. Optional: rows naming a
    // class enrol into the current term when this is absent (auto-enrol,
    // 2026-12-30); rows with no class stay roster-only.
    targetTermId: z.string().uuid().optional(),
  })
  .strict();
export type CommitScanInput = z.infer<typeof commitScanSchema>;

// ---------------------------------------------------------------------------
// 4. What the extraction endpoint returns to the review screen.
export interface ScanExtractionResponse {
  jobId: string;
  rows: ExtractedStudentRow[];
  // The model's one-line note about the page as a whole — cut off, obscured,
  // not a register at all. Surfaced above the grid because it explains a
  // whole bad extraction in a way per-row flags cannot.
  pageNotes: string | null;
  // Class arms the school actually has, echoed so the review grid can offer
  // them as a dropdown rather than making the admin retype a name the
  // resolver will then reject for not matching.
  knownClassArms: string[];
}

// GET /student-scan/availability (2026-10-11). `reason` says why the camera is
// not offered, because the two cases need different words: AI itself is off
// (for the school or the deployment), or Smart Import has not been switched on
// for this school, which only the SchoolKit team can do.
export const SCAN_UNAVAILABLE_REASONS = ["AI_UNAVAILABLE", "NOT_ENABLED"] as const;
export type ScanUnavailableReason = (typeof SCAN_UNAVAILABLE_REASONS)[number];

export interface ScanAvailabilityDto {
  available: boolean;
  reason: ScanUnavailableReason | null;
  /**
   * Smart Import beta (2026-10-24): who at the school accepted how register
   * photos are handled, before its first scan. Null: nobody yet, and a scan
   * is refused (SMART_IMPORT_CONSENT_REQUIRED) until someone does.
   */
  consent: ScanConsentDto | null;
}

// POST /student-scan/consent. Owner or admin, once per school.
export interface ScanConsentDto {
  at: string;
  /** The staff member's name, or null if they have since left. */
  byName: string | null;
}

/** 403 code when a school without Smart Import tries to scan. */
export const SMART_IMPORT_DISABLED = "SMART_IMPORT_DISABLED";

/** 403 code when the school has not yet accepted how register photos are handled. */
export const SMART_IMPORT_CONSENT_REQUIRED = "SMART_IMPORT_CONSENT_REQUIRED";

// ---------------------------------------------------------------------------
// 5. The beta (2026-10-24): how well the reading went, as COUNTS.
//
// Worked out by the server at commit, by comparing what it read (the job's
// previewSnapshot) with the rows the admin saved, matched by rowNumber. Never
// any text: no names, no numbers, no dates. It is how we learn, from real
// registers, which fields the reading gets wrong, without keeping a copy of
// any child's details beyond the ones the school chose to save.

/** The fields both the reading and the review grid carry. */
export const SCAN_REVIEW_FIELDS = [
  "admissionNumber",
  "firstName",
  "middleName",
  "lastName",
  "dateOfBirth",
  "gender",
  "classArm",
] as const;
export type ScanReviewField = (typeof SCAN_REVIEW_FIELDS)[number];

export const SCAN_REVIEW_FIELD_LABELS: Record<ScanReviewField, string> = {
  admissionNumber: "Admission number",
  firstName: "First name",
  middleName: "Middle name",
  lastName: "Surname",
  dateOfBirth: "Date of birth",
  gender: "Gender",
  classArm: "Class",
};

const fieldCountsSchema = z.object({ changed: z.number().int().min(0), flagged: z.number().int().min(0) }).strict();

/** ImportJob.scanReview. Counts only; `review` is null until the admin saves. */
export const scanReviewStatsSchema = z
  .object({
    /** Seconds the reading took, measured by the server. */
    readSeconds: z.number().min(0),
    rowsRead: z.number().int().min(0),
    review: z
      .object({
        /** Rows read and still there at save, compared field by field. */
        rowsKept: z.number().int().min(0),
        /** Rows read that the admin removed. */
        rowsRemoved: z.number().int().min(0),
        /** Per field, over the kept rows: cells the admin changed, and cells the reading flagged as unreadable. */
        fields: z
          .object({
            admissionNumber: fieldCountsSchema,
            firstName: fieldCountsSchema,
            middleName: fieldCountsSchema,
            lastName: fieldCountsSchema,
            dateOfBirth: fieldCountsSchema,
            gender: fieldCountsSchema,
            classArm: fieldCountsSchema,
          })
          .strict(),
        rating: z.enum(SCAN_RATINGS).nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type ScanReviewStats = z.infer<typeof scanReviewStatsSchema>;

// GET /platform-admin/smart-import-beta: SchoolKit's view of the beta, per
// school and in total. Counts only, like the stats above.
export interface SmartImportBetaFieldDto {
  field: ScanReviewField;
  /** Cells compared (kept rows). */
  compared: number;
  changed: number;
  flagged: number;
}

export interface SmartImportBetaTotalsDto {
  scans: number;
  scansSaved: number;
  rowsRead: number;
  rowsKept: number;
  rowsRemoved: number;
  fields: SmartImportBetaFieldDto[];
  ratings: Record<ScanRating, number>;
  /** Null when nothing has been read yet. */
  averageReadSeconds: number | null;
  slowestReadSeconds: number | null;
}

export interface SmartImportBetaSchoolDto extends SmartImportBetaTotalsDto {
  schoolId: string;
  name: string;
  slug: string;
  smartImportEnabled: boolean;
  consentAt: string | null;
  lastScanAt: string | null;
}

export interface SmartImportBetaDto {
  schools: SmartImportBetaSchoolDto[];
  totals: SmartImportBetaTotalsDto;
}
