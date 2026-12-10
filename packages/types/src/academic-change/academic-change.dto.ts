// Academic & Results Flexibility 2.0 — the reusable high-impact-change contract
// (docs/modules/academic-flexibility.md). Every dangerous academic operation
// follows the same four calls:
//
//   POST /academic-changes/preview     validate + analyse impact, store a preview
//   POST /academic-changes/:id/execute confirm with the server's requirements
//   GET  /academic-changes/:id         status / progress / outcome
//   GET  /academic-changes             history
//
// The frontend renders `confirmation` and `impact` as given and never decides
// what a risk level needs: the server enforces the same requirements again.

import { z } from "zod";

export const ACADEMIC_CHANGE_KINDS = [
  "GRADING_SCHEME_CHANGE",
  "GRADE_BOUNDARY_CHANGE",
  "SNAPSHOT_RESTORE",
  "RESULT_REOPEN",
  "GRADING_OVERRIDE_CHANGE",
  "ENROLMENT_REASSIGN",
  "STRUCTURE_ARCHIVE",
  "TERM_SET_CURRENT",
  "STRUCTURE_REMOVE",
] as const;
export type AcademicChangeKind = (typeof ACADEMIC_CHANGE_KINDS)[number];

// ROUTINE       valid change, no existing record is touched; no typed phrase.
// SIGNIFICANT   existing records stay as they are but the change has academic
//               consequences (an earlier term stays on its old scheme); the
//               administrator must acknowledge them.
// DANGER_ZONE   existing scores or results are rewritten or archived; typed
//               phrase, a reason, and a recent password check.
export const ACADEMIC_RISK_LEVELS = ["ROUTINE", "SIGNIFICANT", "DANGER_ZONE"] as const;
export type AcademicRiskLevel = (typeof ACADEMIC_RISK_LEVELS)[number];

// SYNC:  PREVIEWED -> EXECUTING -> COMPLETED | FAILED
// ASYNC: PREVIEWED -> QUEUED -> [STAGING] -> READY -> COMMITTING -> COMPLETED
//        a retryable failure returns to QUEUED/READY with a later next_attempt_at;
//        exhausted attempts or a fatal error end FAILED; CANCELLED only before COMMITTING.
// PREVIEWED -> EXPIRED (token lifetime passed, never executed)
// COMPLETED -> RESTORED (its snapshot was restored)
export const ACADEMIC_OPERATION_STATUSES = [
  "PREVIEWED",
  "QUEUED",
  "STAGING",
  "READY",
  "COMMITTING",
  "EXECUTING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "EXPIRED",
  "RESTORED",
] as const;
/** Statuses in which work is still owed: the operation holds the school's one open slot. */
export const ACADEMIC_OPEN_STATUSES = ["QUEUED", "STAGING", "READY", "COMMITTING", "EXECUTING"] as const;
export type AcademicOperationStatus = (typeof ACADEMIC_OPERATION_STATUSES)[number];

export const CONFIRMATION_PHRASES = {
  CHANGE_GRADING_SCHEME: "CHANGE GRADING SCHEME",
  RESET_ASSESSMENT_SCORES: "RESET ASSESSMENT SCORES",
  RESTORE_ACADEMIC_SNAPSHOT: "RESTORE ACADEMIC SNAPSHOT",
  CHANGE_GRADE_BOUNDARIES: "CHANGE GRADE BOUNDARIES",
  REOPEN_RESULTS: "REOPEN RESULTS",
  REMOVE_STRUCTURE: "REMOVE FROM SCHOOL",

} as const;
export type ConfirmationPhrase = (typeof CONFIRMATION_PHRASES)[keyof typeof CONFIRMATION_PHRASES];

// What the server will require at execute time. Copy it into the dialog.
export interface ConfirmationRequirements {
  /** Exact text the administrator must type, or null when none is needed. */
  typedPhrase: ConfirmationPhrase | null;
  /** The administrator must tick "I understand" (sent as acknowledgedConsequences). */
  acknowledgementRequired: boolean;
  /** A written reason (3-500 characters) is required and is audited. */
  reasonRequired: boolean;
  /** The signed-in user's password must be sent again as currentPassword. */
  reauthenticationRequired: boolean;
}

// Counts only. Never names, contacts or ids of students.
export interface AcademicImpactCounts {
  terms: number;
  termsWithScores: number;
  classArms: number;
  subjects: number;
  students: number;
  teachers: number;
  assessmentScores: number;
  gradebookEntries: number; // (student x subject x term) summaries
  examPaperLinks: number;
  cbtSittings: number;
  draftReportCards: number;
  reviewedReportCards: number; // SUBJECT_REVIEWED + FORM_REVIEWED
  approvedReportCards: number; // PRINCIPAL_APPROVED
  releasedReportCards: number;
  rankings: number; // summaries that carry a stored position
  cumulativeResults: number; // report cards carrying a cumulative rollup
  promotionRecords: number;
}

export interface AcademicImpactBlocker {
  code: string;
  message: string;
  /** What the administrator can do about it. */
  remedy: string;
  termIds?: string[];
}

export interface AcademicImpactWarning {
  code: string;
  message: string;
}

export interface AcademicStrategyOption {
  strategy: "PRESERVE" | "MIGRATE" | "ARCHIVE_AND_RESET" | "RECALCULATE";
  available: boolean;
  /** Why it is unavailable, or what choosing it does. */
  description: string;
  riskLevel: AcademicRiskLevel;
}

export interface AcademicImpactPreview {
  riskLevel: AcademicRiskLevel;
  counts: AcademicImpactCounts;
  /** Terms the new scheme will apply to, with how each is handled. */
  termPlan: Array<{
    termId: string;
    termName: string;
    academicYearName: string;
    scoreCount: number;
    handling:
      | "INHERITS_NEW_SCHEME"
      | "PINNED_TO_PREVIOUS_SCHEME"
      | "SCORES_MIGRATED"
      | "SCORES_ARCHIVED_AND_RESET"
      | "INHERITS_NEW_BOUNDARIES"
      | "PINNED_TO_PREVIOUS_BOUNDARIES"
      | "GRADES_RECALCULATED"
      | "UNCHANGED";
  }>;
  warnings: AcademicImpactWarning[];
  /** Anything here makes execute impossible until it is resolved. */
  blockers: AcademicImpactBlocker[];
  strategies: AcademicStrategyOption[];
  /** For MIGRATE: how many cells convert, skip, or need a decision. */
  migration: null | {
    cellsConverted: number;
    cellsSkippedIncomplete: number;
    cellsOverflowing: number;
    sample: Array<{ fromLabel: string; toLabel: string; before: number; after: number }>;
  };
  consequences: string[];
}

export interface AcademicChangePreviewResponse {
  operationId: string;
  kind: AcademicChangeKind;
  status: AcademicOperationStatus;
  riskLevel: AcademicRiskLevel;
  impact: AcademicImpactPreview;
  confirmation: ConfirmationRequirements;
  /**
   * Shown ONCE, here. Send it back to execute. Bound to the signed-in user,
   * the school, this exact proposal, the configuration revision and the
   * impact fingerprint; single use. Never log it.
   */
  confirmationToken: string;
  expiresAt: string;
  /** True when execute can be called now (no blockers). */
  executable: boolean;
}

export const executeAcademicChangeSchema = z
  .object({
    confirmationToken: z.string().min(20).max(200),
    typedPhrase: z.string().max(80).optional(),
    acknowledgedConsequences: z.boolean().optional(),
    reason: z.string().trim().min(3).max(500).optional(),
    currentPassword: z.string().min(1).max(200).optional(),
    /** Generated by the client per attempt; retrying with the same key returns the same outcome. */
    idempotencyKey: z.string().min(8).max(100),
    /** SYNC runs inside the request. ASYNC queues the change; poll the operation for progress. */
    mode: z.enum(["SYNC", "ASYNC"]).default("SYNC"),
  })
  .strict();
export type ExecuteAcademicChangeInput = z.infer<typeof executeAcademicChangeSchema>;

export interface AcademicOperationDto {
  id: string;
  kind: AcademicChangeKind;
  status: AcademicOperationStatus;
  riskLevel: AcademicRiskLevel;
  actorId: string;
  actorRole: string;
  reason: string | null;
  confirmationMethod: string | null;
  impactSummary: AcademicImpactCounts;
  strategy: string | null;
  snapshotId: string | null;
  progress: { phase: string; done: number; total: number } | null;
  executionMode: "SYNC" | "ASYNC";
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  cancelRequestedAt: string | null;
  /** Durable failure record: a code and whether a retry was or is possible. Never row data. */
  failure: { code: string; retryable: boolean; attempt: number; at: string } | null;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  createdAt: string;
  executedAt: string | null;
  completedAt: string | null;
  tokenExpiresAt: string;
}

export const academicChangeListQuerySchema = z
  .object({
    status: z.enum(ACADEMIC_OPERATION_STATUSES).optional(),
    kind: z.enum(ACADEMIC_CHANGE_KINDS).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
export type AcademicChangeListQuery = z.infer<typeof academicChangeListQuerySchema>;

// ---- Snapshots ---------------------------------------------------------------

export interface AcademicSnapshotDto {
  id: string;
  operationId: string;
  description: string;
  createdBy: string;
  createdAt: string;
  /** Informational retention date; null = kept indefinitely. Never blocks a restore. */
  expiresAt: string | null;
  status: "AVAILABLE" | "RESTORED" | "EXPIRED" | "SUPERSEDED";
  recoverable: boolean;
  /** Why not, when recoverable is false. */
  unavailableReason: string | null;
  affectedTermIds: string[];
  rowCount: number;
  previousRevisionId: string | null;
  newRevisionId: string | null;
  restoredAt: string | null;
}

export interface AcademicRestorePreview {
  /** Send to POST /academic-changes/:operationId/execute with the confirmation token. */
  operationId: string;
  snapshotId: string;
  restorable: boolean;
  /** Conflicts that stop a clean restore. Nothing is overwritten silently. */
  conflicts: Array<{ code: string; message: string; count?: number }>;
  /** Everything the restore will write back or rebind. */
  willRestore: { scores: number; summaries: number; schemeBindings: number; examPapersRelinked: number };
  /** Work done since the change that the restore deliberately leaves as it is. */
  willPreserve: { termsKeptOnNewScheme: number; examPapersLeftAsTheyAre: number };
  /** Records newer than the snapshot that block a clean restore (see `conflicts`). */
  willSkip: { scoresWithNewerEntries: number };
  confirmation: ConfirmationRequirements;
  confirmationToken: string;
  expiresAt: string;
}

export const executeRestoreSchema = executeAcademicChangeSchema;
export type ExecuteRestoreInput = ExecuteAcademicChangeInput;

// ---- Error codes -------------------------------------------------------------
// Every one carries an actionable message; the frontend maps code -> UI, never
// message text.
export const ACADEMIC_CHANGE_ERROR_CODES = [
  "SCHEME_WEIGHTS_INVALID",
  "SCHEME_COMPONENT_INVALID",
  "SCHEME_BASE_STALE",
  "MAPPING_MISSING",
  "MAPPING_AMBIGUOUS",
  "MAPPING_INVALID",
  "PRESERVE_CONFLICTS_WITH_SCOPE",
  "STRATEGY_REQUIRED",
  "PREVIEW_NOT_FOUND",
  "PREVIEW_EXPIRED",
  "PREVIEW_ALREADY_USED",
  "PREVIEW_STALE",
  "CONFIRMATION_TOKEN_INVALID",
  "CONFIRMATION_PHRASE_MISMATCH",
  "ACKNOWLEDGEMENT_REQUIRED",
  "REASON_REQUIRED",
  "REAUTHENTICATION_REQUIRED",
  "CHANGE_BLOCKED",
  "CHANGE_IN_PROGRESS",
  "SNAPSHOT_NOT_FOUND",
  "SNAPSHOT_NOT_RESTORABLE",
  "RESTORE_CONFLICT",
  "COMPONENT_NOT_IN_TERM_SCHEME",
  "ACADEMIC_CHANGE_REQUIRES_REVIEW",
  "SCOPE_INVALID",
  "SCHEME_NO_CHANGE",
  "MIGRATION_OVERFLOW",
  "EXECUTION_FAILED",
  "OPERATION_NOT_CANCELLABLE",
  "OPERATION_NOT_FOUND",
] as const;
export type AcademicChangeErrorCode = (typeof ACADEMIC_CHANGE_ERROR_CODES)[number];
