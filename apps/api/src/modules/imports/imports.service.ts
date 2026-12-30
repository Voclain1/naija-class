import { randomUUID } from "node:crypto";
import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger } from "@nestjs/common";
import { Queue } from "bullmq";

import { Prisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  applyGuardianImportMappingSchema,
  applyStudentImportMappingSchema,
  applyTeacherImportMappingSchema,
  type ApplyGuardianImportMappingInput,
  type ApplyStudentImportMappingInput,
  type ApplyTeacherImportMappingInput,
  type ImportCommitAcceptedResponse,
  type ImportJobDto,
  type GuardianImportRow,
  type ImportJobPreviewSnapshot,
  type CsvImportJobType,
  type ImportMappingAcceptedResponse,
  type ImportUploadResponse,
  type StudentImportRow,
  type TeacherImportRow,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { assertRoomForStudents } from "../../common/plans/plan-limits";
import {
  IMPORTS_JOB_COMMIT,
  IMPORTS_JOB_VALIDATE,
  IMPORTS_QUEUE,
  type TenantJobData,
} from "../../common/queue";
import { StorageService, pathFor as storagePathFor } from "../../common/storage";
import { preflightCsv } from "./imports.csv-parser";
import {
  normalizeImportFiles,
  type ImportUploadFile,
} from "./imports.file-normalizer";
import {
  EngineFatalError,
  badRowsToCsv,
  buildBadRowsFromSource,
  parsePersistedMapping,
  type EngineResult,
} from "./validate.engine";
import { runGuardianValidationEngine } from "./validate-guardians.engine";
import { runStudentValidationEngine } from "./validate-students.engine";
import { runTeacherValidationEngine } from "./validate-teachers.engine";

// Audit actions — singular resource, dotted verb (locked in slice 1).
//
// `import.bad-rows.download` / `import.error-report.download` are three-
// segment exceptions: the middle segment is the sub-resource and the last
// is the verb. The shape stays parseable (resource.subresource.verb).
//
// `student.import.commit` follows the same three-segment shape and is
// listed in phase-1.md line 1158 — written by the COMMIT WORKER (not by
// this service) to ensure it lands inside the worker's transaction. The
// service triggers the worker; the worker writes the audit. See
// workers/commit.handler.ts step 9.
const AUDIT = {
  upload: "import.upload",
  mapping: "import.mapping",
  commit: "import.commit",
  badRowsDownload: "import.bad-rows.download",
  errorReportDownload: "import.error-report.download",
} as const;

// Job-data shape passed to the validate worker. Carries `schoolId` so
// tenantWorker can establish withTenant() context BEFORE any DB call —
// see apps/api/src/common/queue/tenant-worker.ts header for the full
// rationale. `userId` is included because the worker writes audit rows
// and needs the actor.
//
// `type` is on the payload for debugging / logging convenience only —
// the worker re-reads it from ImportJob.type before dispatching. Slice 8
// widened from STUDENTS-only to STUDENTS | GUARDIANS; slice 10 cp2 widened
// to the full ImportJobType (adding TEACHERS).
export interface ValidateJobData extends TenantJobData {
  jobId: string;
  type: CsvImportJobType;
  // Set only when a support (guided-setup) session enqueued the job; the
  // worker revalidates that session instead of owner/admin membership.
  supportSessionId?: string;
}

// Job-data shape for the commit worker (slice 7, widened in slice 8 + 10).
// Same tenancy contract as ValidateJobData; the worker re-streams
// source.csv from storage and re-runs the per-type validation engine
// before doing per-row inserts, so it needs nothing else from the
// payload.
export interface CommitJobData extends TenantJobData {
  jobId: string;
  type: CsvImportJobType;
  supportSessionId?: string;
}

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// Support (guided-setup) sessions may run the student CSV import only.
// The shared lifecycle routes also serve guardian/teacher jobs, so the
// job type is re-checked here — route allowlisting alone cannot see it.
function assertSupportStudentImportOnly(
  authCtx: AuthContext,
  // The DB enum is wider than CsvImportJobType: scanned-register jobs
  // (STUDENTS_SCAN) share these lifecycle routes, and support sessions
  // must be refused for them too — hence the widened parameter.
  type: CsvImportJobType | "STUDENTS_SCAN",
): void {
  if (authCtx.support && type !== "STUDENTS") {
    throw new ForbiddenError("Support access includes student CSV import only.");
  }
}

interface UploadFile {
  buffer: Buffer;
  originalname: string;
  size: number;
}

@Injectable()
export class ImportsService {
  private readonly logger = new Logger(ImportsService.name);

  constructor(
    private readonly storage: StorageService,
    @InjectQueue(IMPORTS_QUEUE)
    private readonly queue: Queue<ValidateJobData | CommitJobData>,
  ) {}

  // ----------------------------------------------------------------------
  // uploadStudents — multipart endpoint.
  //
  // Flow:
  //   1. assertUserActiveAndHasOneOf(["owner", "admin"]) (will become
  //      PermissionsGuard["student.import"] when slice 13 lands).
  //   2. Synchronous CSV preflight: count rows, validate headers, build
  //      the 5-sample-row preview. Throws PayloadTooLargeError /
  //      ValidationError per spec BEFORE any storage write.
  //   3. Insert ImportJob row in PENDING (under withTenant). We do the
  //      insert BEFORE the storage put so the canonical jobId UUID is
  //      what pathFor() uses for the storage path — keeps the layout
  //      "schools/<schoolId>/imports/<jobId>/source.csv" stable across
  //      both backends.
  //   4. Persist source.csv via StorageService. If this fails, the
  //      ImportJob row is rolled back (the put is inside the same
  //      withTenant transaction).
  //   5. Audit + return.
  //
  // Why preflight BEFORE the DB insert: the row caps + header checks are
  // the only "free" rejections we have. Persisting the row first would
  // mean a TOO_MANY_ROWS rejection still wrote (and then orphaned) a
  // pending job. Cheap to fail fast.
  // ----------------------------------------------------------------------
  async uploadStudents(
    authCtx: AuthContext,
    files: UploadFile | UploadFile[],
    reqCtx: RequestContext,
  ): Promise<ImportUploadResponse> {
    return this.uploadImportFile(
      authCtx,
      Array.isArray(files) ? files : [files],
      reqCtx,
      "STUDENTS",
    );
  }

  // POST /imports/guardians/upload — slice 8. Symmetric with uploadStudents
  // (same multipart shape, same CSV preflight, same ImportJob lifecycle).
  // The type discriminator is the only thing that differs; everything else
  // factors into uploadImportFile.
  async uploadGuardians(
    authCtx: AuthContext,
    file: UploadFile,
    reqCtx: RequestContext,
  ): Promise<ImportUploadResponse> {
    return this.uploadImportFile(authCtx, [file], reqCtx, "GUARDIANS");
  }

  // POST /imports/teachers/upload — slice 10 cp2. Same shell as students /
  // guardians; the TEACHERS discriminator routes to the teacher engine +
  // the Invitation-creating commit row. Invite-only: the CSV carries only
  // email + firstName + lastName.
  async uploadTeachers(
    authCtx: AuthContext,
    file: UploadFile,
    reqCtx: RequestContext,
  ): Promise<ImportUploadResponse> {
    return this.uploadImportFile(authCtx, [file], reqCtx, "TEACHERS");
  }

  private async uploadImportFile(
    authCtx: AuthContext,
    files: UploadFile[],
    reqCtx: RequestContext,
    type: CsvImportJobType,
  ): Promise<ImportUploadResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    assertSupportStudentImportOnly(authCtx, type);

    // Multer fileFilter already rejected non-text uploads; we accept any
    // file (the spec doesn't pin a MIME type because Nigerian schools
    // export CSVs from Excel and the type field is unreliable). If the
    // body is empty we surface INVALID_CSV with a clearer message than
    // the parser would emit on a zero-length parse.
    if (files.length === 0 || files.some((f) => !f || f.size === 0)) {
      throw new ValidationError(
        "INVALID_CSV",
        "No file uploaded, or a file was empty.",
      );
    }
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    if (totalSize > 20 * 1024 * 1024) {
      throw new ValidationError(
        "INVALID_FILE_FORMAT",
        "These files are too large together. Upload at most 20 MB at a time.",
      );
    }

    // Preflight — synchronous. Throws on caps / header issues. Done
    // BEFORE the withTenant transaction so we never open a DB tx for an
    // upload we're going to reject. Preflight is type-agnostic (just
    // CSV shape + row count + header inspection).
    // Multi-format: DOCX/XLSX/TSV/TXT/PDF (and several files at once,
    // e.g. one Word list per class) are normalized to one canonical CSV
    // here; everything downstream keeps parsing CSV. See
    // imports.file-normalizer.ts for formats, class hints and guards.
    const normalized = await normalizeImportFiles(files as ImportUploadFile[]);
    const preflight = preflightCsv(normalized.csvBuffer);

    // We need a jobId to derive the storage path; Postgres' uuid()
    // default lives on the column, but doing the insert + put atomically
    // requires the id BEFORE the put. Generate here, pass through.
    const jobId = randomUUID();

    return withTenant(authCtx.schoolId, async (db) => {
      // Persist the source CSV FIRST so an insert failure leaves nothing
      // dangling. Wait — that's wrong: a storage put without the row is
      // an orphan blob. Order: insert row → put → audit, all in the
      // same tenant transaction. If put fails we rollback the row; if
      // audit fails we rollback the row AND need to clean the blob.
      //
      // We accept this small asymmetry: storage cleanup on a tx rollback
      // happens via a deferred deleteImportPrefix() in the catch below.
      // The blob is named after a jobId that no longer exists in the DB,
      // so it is unreachable anyway, but we clean it for hygiene.
      let storagePath: string | null = null;
      try {
        await db.importJob.create({
          data: {
            id: jobId,
            schoolId: authCtx.schoolId,
            type,
            status: "PENDING",
            sourceFileUrl: storagePathFor(authCtx.schoolId, {
              kind: "import-source",
              jobId,
            }),
            totalRows: preflight.totalRows,
            createdBy: authCtx.userId,
          },
        });

        storagePath = await this.storage.put(
          authCtx.schoolId,
          { kind: "import-source", jobId },
          normalized.csvBuffer,
          "text/csv",
        );

        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT.upload,
            entityType: "import_job",
            entityId: jobId,
            ipAddress: reqCtx.ipAddress,
            // Audit metadata MUST stay free of identifying PII. Row
            // counts + filename are not PII; the file CONTENTS are, but
            // those live in the storage object (tenant-scoped path) and
            // never enter the audit log.
            metadata: {
              type,
              totalRows: preflight.totalRows,
              headerCount: preflight.headers.length,
              fileName: files.map((f) => f.originalname).join(", ").slice(0, 500),
              fileSize: totalSize,
              sourceFormats: normalized.formats,
              sourceFileCount: normalized.fileCount,
              sourceTableCount: normalized.tableCount,
            },
          },
        });

        return {
          jobId,
          status: "PENDING" as const,
          type,
          headers: preflight.headers,
          sampleRows: preflight.sampleRows,
          totalRows: preflight.totalRows,
        };
      } catch (e) {
        // If we'd already persisted the blob and the audit insert blew
        // up, clean up the blob best-effort. The tenantWorker / Bull
        // queue never sees this jobId, so the half-state is bounded.
        if (storagePath !== null) {
          this.storage
            .deleteImportPrefix(authCtx.schoolId, jobId)
            .catch((cleanupErr) =>
              this.logger.warn(
                `Failed to clean storage for failed import ${jobId}: ${
                  cleanupErr instanceof Error
                    ? cleanupErr.message
                    : String(cleanupErr)
                }`,
              ),
            );
        }
        throw e;
      }
    });
  }

  // ----------------------------------------------------------------------
  // applyMapping — POST /imports/:jobId/mapping
  //
  // Validates the mapping covers every required Student field, persists
  // columnMapping + options on the row, flips status PENDING → VALIDATING,
  // and enqueues the validate worker job. The enqueue passes schoolId
  // FROM authCtx (NOT from request body) — the tenant-safety invariant
  // established in cp1's tenantWorker comment header.
  //
  // cp2 enqueues the validate job; cp3 replaces the stub processor with
  // the real logic. The endpoint shape doesn't change between cp2 and
  // cp3 — the UI works against this endpoint today.
  // ----------------------------------------------------------------------
  async applyMapping(
    authCtx: AuthContext,
    jobId: string,
    rawInput: unknown,
    reqCtx: RequestContext,
  ): Promise<ImportMappingAcceptedResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    // Load the job FIRST so we know which mapping schema to validate
    // against. Slice 8 polymorphism: STUDENTS jobs validate the body
    // with applyStudentImportMappingSchema; GUARDIANS jobs use
    // applyGuardianImportMappingSchema. The body shape is otherwise
    // identical — only the target-field enum + required-set differ.
    let jobType: CsvImportJobType;
    await withTenant(authCtx.schoolId, async (db) => {
      const job = await db.importJob.findUnique({
        where: { id: jobId },
        select: { id: true, status: true, type: true },
      });
      if (!job) throw new NotFoundError("Import job not found.");
      assertSupportStudentImportOnly(authCtx, job.type);
      if (job.status !== "PENDING") {
        throw new ConflictError(
          "JOB_NOT_IN_PENDING_STATE",
          `Mapping can only be applied to a PENDING job. Current status: ${job.status}.`,
        );
      }
      // A scan job has no column mapping — the model already mapped the
      // fields, which is the whole feature. Today this is also unreachable
      // (scans are created READY, and the status gate above fires first), so
      // it is a belt-and-braces check whose real job is to fail loudly if a
      // future change ever makes a scan job PENDING. Without it, such a
      // change would silently write a columnMapping onto a job that has no
      // source file to apply it to.
      if (job.type === "STUDENTS_SCAN") {
        throw new ConflictError(
          "WRONG_JOB_TYPE",
          "A scanned register has no column mapping step.",
        );
      }
      jobType = job.type;
    });

    // jobType is set inside the withTenant callback above; TS can't see
    // through the closure assignment so we narrow with !.
    const type = jobType!;
    const resourceLabel =
      type === "STUDENTS"
        ? "student"
        : type === "GUARDIANS"
          ? "guardian"
          : "teacher";

    const schema =
      type === "STUDENTS"
        ? applyStudentImportMappingSchema
        : type === "GUARDIANS"
          ? applyGuardianImportMappingSchema
          : applyTeacherImportMappingSchema;
    const parsed = schema.safeParse(rawInput);
    if (!parsed.success) {
      // The schema's superRefine produces a `missing` array in
      // issue.params (a ZodCustomIssue) when required fields are absent —
      // surface the spec's MISSING_REQUIRED_MAPPING code so the wizard
      // can light up the offending dropdowns without parsing the message.
      const missing = extractMissingFromZodIssues(parsed.error.issues);
      if (missing.length > 0) {
        throw new ValidationError(
          "MISSING_REQUIRED_MAPPING",
          `Required ${resourceLabel} fields not mapped: ${missing.join(", ")}.`,
          { missing },
        );
      }
      throw new ValidationError(
        "Invalid mapping payload",
        formatZodIssues(parsed.error.issues),
      );
    }
    const input:
      | ApplyStudentImportMappingInput
      | ApplyGuardianImportMappingInput
      | ApplyTeacherImportMappingInput = parsed.data;

    // ----------------------------------------------------------------------
    // Class-arm preconditions (2026-08-09; docs/modules/student-import-
    // enrollment.md D3/D4).
    //
    // These are properties of the WHOLE JOB, not of any row, so they fail
    // here — once, with an actionable message — rather than as N identical
    // per-row errors the admin has to scroll through a preview to discover.
    //
    // Auto-enrol (2026-12-30): mapping the class column is enough — rows
    // naming a class enrol into the CURRENT term unless an explicit
    // targetTermId says otherwise. The mapping screen labels that default
    // where the choice is made. What still fails here, once: an explicit
    // term that does not exist, no current term to enrol into, or no
    // classes at all.
    // ----------------------------------------------------------------------
    const mapsClassArm =
      type === "STUDENTS" &&
      Object.values(input.columnMapping).some((target) => target === "classArm");

    if (mapsClassArm) {
      const targetTermId = input.options?.targetTermId;

      await withTenant(authCtx.schoolId, async (db) => {
        const term = targetTermId
          ? await db.term.findFirst({
              where: { id: targetTermId, schoolId: authCtx.schoolId },
              select: { id: true },
            })
          : await db.term.findFirst({
              where: { schoolId: authCtx.schoolId, isCurrent: true },
              select: { id: true },
            });
        if (!term) {
          throw new ValidationError(
            targetTermId ? "TARGET_TERM_NOT_FOUND" : "NO_CURRENT_TERM",
            targetTermId
              ? "The selected term no longer exists. Pick another."
              : "No current term is set, so these students cannot be put in their classes yet. " +
                "Set the current term under Settings → Academic, or leave the class column unmapped to import without enrolling.",
          );
        }

        // No arm prerequisite: a row naming a level resolves to that
        // level's default arm, created at commit if absent. Only a school
        // with no levels at all cannot satisfy the column.
        const levelCount = await db.classLevel.count({ where: { isActive: true } });
        if (levelCount === 0) {
          throw new ValidationError(
            "NO_CLASS_LEVELS",
            "This school has no classes yet. " +
              "Add them under Settings → Academic → Class Levels, or leave the class column unmapped.",
          );
        }
      });
    }

    await withTenant(authCtx.schoolId, async (db) => {
      // Re-fetch with the status guard inside the SAME tx as the update
      // so a concurrent applyMapping can't race past PENDING. (Belt-and-
      // braces — the loader at the top of this method already filtered
      // PENDING-only types, but a status flip between then and now
      // would otherwise sneak through.)
      const job = await db.importJob.findUnique({
        where: { id: jobId },
        select: { status: true },
      });
      if (!job || job.status !== "PENDING") {
        throw new ConflictError(
          "JOB_NOT_IN_PENDING_STATE",
          `Mapping can only be applied to a PENDING job.`,
        );
      }

      await db.importJob.update({
        where: { id: jobId },
        data: {
          columnMapping: {
            // The mapping object is what the validate worker reads.
            // `options` lives alongside it so the worker can find
            // dateFormat / treatBlankAs in one fetch.
            mapping: input.columnMapping,
            options: input.options ?? {
              dateFormat: "YYYY-MM-DD",
              treatBlankAs: "skip",
            },
          },
          status: "VALIDATING",
        },
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.mapping,
          entityType: "import_job",
          entityId: jobId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            // Header names ARE allowed in audit metadata — they came
            // from the school's own file (e.g. "Adm No", "DOB") and are
            // not PII.
            type,
            mappedHeaderCount: Object.keys(input.columnMapping).length,
            mappedFieldCount: Object.values(input.columnMapping).filter(
              (v) => v !== null,
            ).length,
          },
        },
      });
    });

    // Enqueue AFTER the DB commit. If the enqueue fails the row sits in
    // VALIDATING forever — known limitation; Redis being down is
    // detected at startup. schoolId from authCtx — never from a body
    // field.
    await this.queue.add(
      IMPORTS_JOB_VALIDATE,
      {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        jobId,
        type,
        supportSessionId: authCtx.support?.supportSessionId,
      },
      // Job id mirrors the ImportJob id so BullMQ's dedup catches an
      // accidental double-enqueue (rare, but the column mapping endpoint
      // is idempotent w.r.t. the row — calling it twice would normally
      // enqueue twice).
      { jobId },
    );

    return {
      jobId,
      status: "VALIDATING" as const,
    };
  }

  // ----------------------------------------------------------------------
  // getJob — GET /imports/:jobId
  //
  // The wizard polls this to learn when validation completes. Returns
  // the canonical ImportJobDto shape (lossy projection of the row — no
  // sourceFileUrl exposed, no createdBy exposed; those are server-side
  // concerns).
  // ----------------------------------------------------------------------
  async getJob(authCtx: AuthContext, jobId: string): Promise<ImportJobDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.importJob.findUnique({
        where: { id: jobId },
        select: IMPORT_JOB_SELECT,
      });
      if (!row) throw new NotFoundError("Import job not found.");
      assertSupportStudentImportOnly(authCtx, row.type);
      return toImportJobDto(row);
    });
  }

  // ----------------------------------------------------------------------
  // deleteJob — DELETE /imports/:jobId
  //
  // Per spec: only deletable when status is NOT in (VALIDATING,
  // COMMITTING) — those are workers-in-flight states and deleting the
  // row out from under them would leave the worker writing to a missing
  // FK. Returns 409 otherwise. Cleans the storage prefix (source.csv
  // for cp2; cp3+ may also have error-report.csv).
  // ----------------------------------------------------------------------
  async deleteJob(
    authCtx: AuthContext,
    jobId: string,
    reqCtx: RequestContext,
  ): Promise<void> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    await withTenant(authCtx.schoolId, async (db) => {
      const row = await db.importJob.findUnique({
        where: { id: jobId },
        select: { id: true, status: true },
      });
      if (!row) throw new NotFoundError("Import job not found.");
      if (row.status === "VALIDATING" || row.status === "COMMITTING") {
        throw new ConflictError(
          "JOB_IN_PROGRESS",
          `Cannot delete a job while it is ${row.status}. Wait for it to finish or fail, then retry.`,
        );
      }

      await db.importJob.delete({ where: { id: jobId } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "import.abort",
          entityType: "import_job",
          entityId: jobId,
          ipAddress: reqCtx.ipAddress,
          metadata: { previousStatus: row.status },
        },
      });
    });

    // Storage cleanup outside the DB tx — the path layout is
    // schools/<schoolId>/imports/<jobId>/ which is tenant-scoped, and
    // deleteImportPrefix is idempotent. Failure here is logged but
    // doesn't fail the request: the DB row is already gone, which is
    // the security-relevant part.
    await this.storage.deleteImportPrefix(authCtx.schoolId, jobId).catch((e) =>
      this.logger.warn(
        `Failed to clean storage for deleted import ${jobId}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      ),
    );
  }

  // ----------------------------------------------------------------------
  // generateBadRowsCsv — GET /imports/:jobId/bad-rows.csv
  //
  // Re-streams the source CSV and re-runs the same validation engine the
  // worker ran, then serialises every BAD row to CSV with an `_errors`
  // column. Why re-stream rather than persist a full bad-rows list on
  // the row: previewSnapshot stores only the first 50 of each pile (per
  // spec line 879); a 10k-row file with 8k bad rows would otherwise need
  // a 1–2 MB JSON column. The engine is deterministic against the same
  // source + mapping, so the re-run produces the same bytes as the
  // wizard's poll saw.
  //
  // NDPR-relevant: this is a PII export — bad rows contain student names,
  // DOBs, phone numbers, etc. Spec line 1236 calls for an audit row so
  // compliance reviews show who downloaded what. Action key:
  // `import.bad-rows.download`. The signed-URL TTL (for R2) is owned by
  // the storage layer; here we just emit bytes from a tenant-checked
  // route.
  //
  // Status guards:
  //   - READY            → download allowed
  //   - COMPLETED        → also allowed (post-commit; bad rows still
  //                        useful to the admin)
  //   - FAILED           → 409, no bad-rows to show
  //   - PENDING/VALIDATING/COMMITTING → 409, not yet validated
  // ----------------------------------------------------------------------
  async generateBadRowsCsv(
    authCtx: AuthContext,
    jobId: string,
    reqCtx: RequestContext,
  ): Promise<{ filename: string; content: Buffer }> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const job = await withTenant(authCtx.schoolId, async (db) => {
      const row = await db.importJob.findUnique({
        where: { id: jobId },
        select: {
          id: true,
          status: true,
          type: true,
          columnMapping: true,
        },
      });
      if (!row) throw new NotFoundError("Import job not found.");
      assertSupportStudentImportOnly(authCtx, row.type);
      if (row.status !== "READY" && row.status !== "COMPLETED") {
        throw new ConflictError(
          "JOB_NOT_VALIDATED",
          `Bad-rows CSV is only available after validation. Current status: ${row.status}.`,
        );
      }
      return row;
    });

    let mapping;
    try {
      mapping = parsePersistedMapping(job.columnMapping);
    } catch (e) {
      // Mapping should be coherent — the cp2 endpoint validated it. If
      // it's not, the job is unusable; the wizard should never reach
      // this endpoint for such a row, but surface a 409 just in case.
      if (e instanceof EngineFatalError) {
        throw new ConflictError("MAPPING_INCOHERENT", e.message);
      }
      throw e;
    }

    let sourceBytes: Buffer;
    try {
      sourceBytes = await this.storage.get(authCtx.schoolId, {
        kind: "import-source",
        jobId,
      });
    } catch (e) {
      // The source file is gone. The job row is still here but unusable.
      // 409 is more accurate than 500 — the resource state is wrong, not
      // an internal failure.
      throw new ConflictError(
        "SOURCE_MISSING",
        `Source CSV is no longer available for this import: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }

    // Re-run the engine. Caller is responsible for the audit row — we
    // emit it BEFORE returning so the NDPR record is in place even if
    // the response stream fails mid-flight. Per-type dispatch (slice 8 +
    // 10): students, guardians, and teachers use different engines. The
    // downstream consumers (buildBadRowsFromSource + badRowsToCsv) only
    // touch `bad` + `headers`, which are uniform across the union — no
    // row-payload type ever leaks out of this block.
    type EngineResultEither =
      | EngineResult<StudentImportRow>
      | EngineResult<GuardianImportRow>
      | EngineResult<TeacherImportRow>;
    const engineResult = await withTenant(
      authCtx.schoolId,
      async (db): Promise<EngineResultEither> => {
        if (job.type === "STUDENTS") {
          return runStudentValidationEngine(
            db,
            sourceBytes,
            mapping.mapping,
            mapping.options,
            authCtx.schoolId,
          );
        }
        if (job.type === "GUARDIANS") {
          return runGuardianValidationEngine(
            db,
            sourceBytes,
            mapping.mapping,
            mapping.options,
          );
        }
        return runTeacherValidationEngine(
          db,
          sourceBytes,
          mapping.mapping,
          mapping.options,
        );
      },
    );

    const badWithSource = buildBadRowsFromSource(sourceBytes, engineResult.bad);
    const csv = badRowsToCsv(engineResult.headers, badWithSource);

    await withTenant(authCtx.schoolId, async (db) => {
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.badRowsDownload,
          entityType: "import_job",
          entityId: jobId,
          ipAddress: reqCtx.ipAddress,
          // PII-free: row counts are not student data, and the action
          // name itself flags the export. The exported file contents
          // contain PII but live in storage / the response body, NOT in
          // the audit table.
          metadata: {
            badRowCount: badWithSource.length,
            totalRows: engineResult.totalRows,
          },
        },
      });
    });

    return {
      filename: `import-${jobId}-bad-rows.csv`,
      content: csv,
    };
  }

  // ----------------------------------------------------------------------
  // triggerCommit — POST /imports/:jobId/commit
  //
  // Lifecycle: status MUST be READY. Flips READY → COMMITTING and enqueues
  // an IMPORTS_JOB_COMMIT BullMQ job. The worker re-streams source.csv,
  // re-runs the validation engine (defends partial-success retry via
  // external dedup against already-committed rows), and per-row inserts.
  //
  // Two duplicate-commit defences:
  //   1. The status guard here is the FIRST defence: two POST /commit
  //      hitting back-to-back race on the importJob.update — Postgres
  //      serialises them, and the second observes status=COMMITTING and
  //      throws 409 JOB_NOT_IN_READY_STATE.
  //   2. The worker's status guard (commit.handler step 1) accepts only
  //      COMMITTING — if (somehow) both workers do start, the second sees
  //      a row that's already had its status changed by step 8 (to
  //      COMPLETED) or is mid-COMMIT and exits as `{status: "skipped"}`.
  //
  // BullMQ's per-job-id dedup is the THIRD belt: we pass `{ jobId }` as
  // the BullMQ job id (same as validate), so a back-to-back enqueue with
  // the same jobId is rejected by BullMQ even before the worker picks
  // it up.
  //
  // Audit:
  //   - `import.commit` (lifecycle, like import.upload / import.mapping)
  //     written HERE with the user's IP.
  //   - `student.import.commit` (business event with row counts) written
  //     by the worker after the inserts complete — see
  //     workers/commit.handler.ts step 9.
  // ----------------------------------------------------------------------
  async triggerCommit(
    authCtx: AuthContext,
    jobId: string,
    reqCtx: RequestContext,
  ): Promise<ImportCommitAcceptedResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    // The type lookup happens inside the withTenant so the gate is part
    // of the same RLS-scoped read. Hoist it out via assignment for the
    // enqueue below (BullMQ payload carries `type` for log/debug only —
    // the worker re-reads from the row).
    let jobType: CsvImportJobType;
    await withTenant(authCtx.schoolId, async (db) => {
      const job = await db.importJob.findUnique({
        where: { id: jobId },
        select: { id: true, status: true, type: true, validRows: true },
      });
      if (!job) throw new NotFoundError("Import job not found.");
      assertSupportStudentImportOnly(authCtx, job.type);
      if (job.status !== "READY") {
        throw new ConflictError(
          "JOB_NOT_IN_READY_STATE",
          `Commit can only be triggered on a READY job. Current status: ${job.status}.`,
        );
      }
      // REACHABLE, unlike the mapping guard above, and therefore load-bearing:
      // a scan job sits in READY exactly like a validated CSV job, so the
      // status gate does NOT exclude it. Without this check an admin could
      // commit a scan through the CSV endpoint, where the worker would read a
      // null columnMapping and an empty sourceFileUrl and fail in a way that
      // reports as a corrupt import rather than as the wrong endpoint.
      //
      // More importantly, it would bypass D4's human gate: the CSV commit
      // path takes its rows from the stored source file, so it would commit
      // the MODEL's extraction rather than the admin's reviewed corrections.
      // Scans commit through POST /student-scan/:jobId/commit, which takes
      // the reviewed rows in the request body.
      if (job.type === "STUDENTS_SCAN") {
        throw new ConflictError(
          "WRONG_JOB_TYPE",
          "A scanned register is committed from its review screen, not through the CSV import path.",
        );
      }
      jobType = job.type;

      // The plan's student cap, for the whole import at once, so it is
      // refused rather than half done. Blocks only under
      // PLAN_ENFORCEMENT=enforce (docs/modules/plans.md D3).
      if (job.type === "STUDENTS") {
        await assertRoomForStudents(db, authCtx.schoolId, job.validRows ?? 0);
      }

      await db.importJob.update({
        where: { id: jobId },
        data: { status: "COMMITTING" },
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.commit,
          entityType: "import_job",
          entityId: jobId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            // PII-free: counts + type only.
            type: job.type,
            validRowsAtTrigger: job.validRows,
          },
        },
      });
    });

    await this.queue.add(
      IMPORTS_JOB_COMMIT,
      {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        jobId,
        type: jobType!,
        supportSessionId: authCtx.support?.supportSessionId,
      },
      // BullMQ job id mirrors the ImportJob id (same convention as the
      // validate enqueue). A duplicate enqueue from a retry / double-tap
      // would be rejected by BullMQ at the queue layer, in addition to
      // the status guard above.
      { jobId: `commit-${jobId}` },
    );

    return {
      jobId,
      status: "COMMITTING" as const,
    };
  }

  // ----------------------------------------------------------------------
  // generateErrorReportCsv — GET /imports/:jobId/error-report.csv
  //
  // Unlike bad-rows.csv (which RE-RUNS the engine), the error report is
  // PERSISTED by the commit worker at job-completion time. The reason:
  // the report includes commit-time race-condition failures that the
  // engine cannot reproduce after the fact (the colliding row may have
  // been committed by another admin and stayed committed).
  //
  // This endpoint just reads the persisted bytes from storage. Audit row
  // (NDPR — PII export) before returning bytes.
  //
  // Status guards:
  //   - COMPLETED + hasErrorReport → 200, serve bytes
  //   - COMPLETED + no error report → 409 NO_ERROR_REPORT (the import was
  //     fully clean; nothing to download)
  //   - anything else → 409 JOB_NOT_COMPLETED
  // ----------------------------------------------------------------------
  async generateErrorReportCsv(
    authCtx: AuthContext,
    jobId: string,
    reqCtx: RequestContext,
  ): Promise<{ filename: string; content: Buffer }> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const job = await withTenant(authCtx.schoolId, async (db) => {
      const row = await db.importJob.findUnique({
        where: { id: jobId },
        select: {
          id: true,
          status: true,
          type: true,
          errorReportUrl: true,
        },
      });
      if (!row) throw new NotFoundError("Import job not found.");
      assertSupportStudentImportOnly(authCtx, row.type);
      if (row.status !== "COMPLETED") {
        throw new ConflictError(
          "JOB_NOT_COMPLETED",
          `Error report is only available after commit completes. Current status: ${row.status}.`,
        );
      }
      if (row.errorReportUrl === null) {
        throw new ConflictError(
          "NO_ERROR_REPORT",
          "This import had no errors — there is no error report to download.",
        );
      }
      return row;
    });

    let content: Buffer;
    try {
      content = await this.storage.get(authCtx.schoolId, {
        kind: "import-error-report",
        jobId,
      });
    } catch (e) {
      // The DB row says we have a report but storage doesn't. Either an
      // R2 outage or someone hand-cleaned the bucket. 409 is more
      // accurate than 500 — the resource state is wrong.
      throw new ConflictError(
        "ERROR_REPORT_MISSING",
        `Error report is no longer available in storage: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }

    // Reference the selected column so the linter doesn't whine about
    // errorReportUrl being read-but-unused. The path itself is a server
    // concern; we just confirmed above that it was set.
    void job.errorReportUrl;

    await withTenant(authCtx.schoolId, async (db) => {
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.errorReportDownload,
          entityType: "import_job",
          entityId: jobId,
          ipAddress: reqCtx.ipAddress,
          // PII-free: just the byte size.
          metadata: {
            sizeBytes: content.length,
          },
        },
      });
    });

    return {
      filename: `import-${jobId}-error-report.csv`,
      content,
    };
  }
}

// -------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------

const IMPORT_JOB_SELECT = {
  id: true,
  type: true,
  status: true,
  totalRows: true,
  validRows: true,
  invalidRows: true,
  committedRows: true,
  notEnrolledRows: true,
  previewSnapshot: true,
  // errorReportUrl is selected but NEVER exposed in the DTO — the wizard
  // gets a boolean (hasErrorReport) and the download flows through
  // GET /imports/:jobId/error-report.csv with an audit row. Same
  // discipline as sourceFileUrl (selected for deleteJob's storage cleanup
  // path, not exposed).
  errorReportUrl: true,
  failedReason: true,
  createdAt: true,
  completedAt: true,
} satisfies Prisma.ImportJobSelect;

type ImportJobRow = Prisma.ImportJobGetPayload<{
  select: typeof IMPORT_JOB_SELECT;
}>;

function toImportJobDto(row: ImportJobRow): ImportJobDto {
  return {
    jobId: row.id,
    type: row.type,
    status: row.status,
    totalRows: row.totalRows,
    validRows: row.validRows,
    invalidRows: row.invalidRows,
    committedRows: row.committedRows,
    notEnrolledRows: row.notEnrolledRows,
    previewSnapshot: (row.previewSnapshot ?? null) as ImportJobPreviewSnapshot | null,
    hasErrorReport: row.errorReportUrl !== null,
    failedReason: row.failedReason,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

function formatZodIssues(
  issues: { path: (string | number)[]; message: string }[],
): { issues: { path: string; message: string }[] } {
  return {
    issues: issues.map((i) => ({
      path: i.path.join("."),
      message: i.message,
    })),
  };
}

// Pulls the `missing` array out of a ZodCustomIssue produced by the
// applyStudentImportMappingSchema superRefine. ZodIssue is a union and
// only the custom variant carries `params`; we narrow defensively rather
// than casting at the call site.
function extractMissingFromZodIssues(issues: readonly unknown[]): string[] {
  for (const issue of issues) {
    if (typeof issue !== "object" || issue === null) continue;
    const params = (issue as { params?: unknown }).params;
    if (typeof params !== "object" || params === null) continue;
    const missing = (params as { missing?: unknown }).missing;
    if (Array.isArray(missing) && missing.every((m) => typeof m === "string")) {
      return missing as string[];
    }
  }
  return [];
}
