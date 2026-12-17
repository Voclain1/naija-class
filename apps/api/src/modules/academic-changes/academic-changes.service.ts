import { randomBytes, timingSafeEqual } from "node:crypto";

import { Injectable, Logger } from "@nestjs/common";

import { Prisma, withTenant } from "@school-kit/db";
import {
  BaseError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  parseAcademicChangeProposal,
  type AcademicChangeListQuery,
  type AcademicChangePreviewResponse,
  type AcademicImpactCounts,
  type AcademicOperationDto,
  type AcademicRestorePreview,
  type AcademicSnapshotDto,
  type ConfirmationRequirements,
  type ExecuteAcademicChangeInput,
  type AcademicChangeProposal,
  type GradingOverrideDto,
  type ReportCardRevisionHistoryDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { overrideSpecificity } from "../grading/grading-resolution";
import { assertReauthenticated } from "./reauthenticate";
import { getActiveUserRoleKeys } from "../../common/auth/role-check";
import { AggregationService } from "../assessment/aggregation.service";
import { lockAcademicConfigExclusive, tryLockAcademicConfigExclusive, type TenantDb } from "../grading/grading-resolution";
import { newId } from "./grading-change.analysis";
import { gradingOverrideHandler } from "./grading-override.handler";
import { resultReopenHandler } from "./result-reopen.handler";
import { enrolmentReassignHandler, structureArchiveHandler, structureRemoveHandler, termSetCurrentHandler } from "./academic-structure.handlers";
import { gradeBoundaryHandler } from "./boundary-change.handler";
import type { ChangeHandler } from "./change-handler";
import { gradingSchemeHandler } from "./grading-handler";
import { hashOf, sha256Hex } from "./grading-change.rules";
import { analyseRestore, applyRestore } from "./snapshot-restore";

// Handlers are generic over their own proposal and plan; the registry is keyed by
// kind and the proposal is validated by that kind's parser before it is used.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHandler = ChangeHandler<any, any>;

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// How long a preview's confirmation token lives, and how long a snapshot is kept.
export const PREVIEW_TTL_MS = 15 * 60_000;
// Snapshot retention is configuration, not policy: unset means snapshots are kept
// indefinitely. A value only stamps an informational date; nothing deletes a
// snapshot or refuses a restore because of it (owner's instruction, pending an
// approved retention policy).
export function snapshotRetentionDays(): number | undefined {
  const n = Number(process.env.ACADEMIC_SNAPSHOT_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}
const EXECUTE_TIMEOUT_MS = 120_000;

/**
 * The change kinds that ARE grading-scheme changes (Sprint 3 defaults,
 * Voclain 2026-12-18): Principal, Head Teacher and Exam Officer may run
 * these alongside owner/admin. Every other kind (result reopen, enrolment
 * reassign, structure archive/remove, term set-current, snapshot restore)
 * stays owner/admin-only, even though all of them share the
 * grading-scheme.update controller permission.
 */
export const GRADING_CHANGE_KINDS = [
  "GRADING_SCHEME_CHANGE", "GRADE_BOUNDARY_CHANGE", "GRADING_OVERRIDE_CHANGE",
] as const;

/** Mirror of GRADING_SCHEME_WRITE_ROLES in grading.service.ts (kept in sync by grading-roles.spec.ts; importing it here would cycle). */
export const GRADING_CHANGE_WRITE_ROLES = [
  "owner", "admin", "principal", "head_teacher", "exam_officer",
] as const;

export function canRunAcademicChangeKind(roleKeys: readonly string[], kind: string): boolean {
  if (roleKeys.includes("owner") || roleKeys.includes("admin")) return true;
  return (GRADING_CHANGE_KINDS as readonly string[]).includes(kind)
    && roleKeys.some((k) => (GRADING_CHANGE_WRITE_ROLES as readonly string[]).includes(k));
}

const NO_CONFIRMATION: ConfirmationRequirements = {
  typedPhrase: null,
  acknowledgementRequired: false,
  reasonRequired: false,
  reauthenticationRequired: false,
};

function bindToken(b: { operationId: string; schoolId: string; actorId: string; kind: string; proposalHash: string; baseRevisionId: string; fingerprint: string; token: string }): string {
  return sha256Hex([b.operationId, b.schoolId, b.actorId, b.kind, b.proposalHash, b.baseRevisionId, b.fingerprint, b.token].join("|"));
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

@Injectable()
export class AcademicChangesService {
  private readonly logger = new Logger(AcademicChangesService.name);

  private readonly handlers: Record<string, AnyHandler>;

  constructor(aggregation: AggregationService) {
    this.handlers = {
      GRADING_SCHEME_CHANGE: gradingSchemeHandler(aggregation),
      GRADE_BOUNDARY_CHANGE: gradeBoundaryHandler,
      RESULT_REOPEN: resultReopenHandler,
      GRADING_OVERRIDE_CHANGE: gradingOverrideHandler(aggregation),
      ENROLMENT_REASSIGN: enrolmentReassignHandler,
      STRUCTURE_ARCHIVE: structureArchiveHandler,
      TERM_SET_CURRENT: termSetCurrentHandler,
      STRUCTURE_REMOVE: structureRemoveHandler,
    };
  }

  /** Set by the execution service: told when an operation is queued so it can start at once. */
  onQueued: ((schoolId: string, operationId: string) => void) | null = null;

  getHandler(kind: string): AnyHandler | undefined {
    return this.handlers[kind];
  }

  /** Registers another kind of change (Stage 2/3 modules, and tests). A kind cannot be replaced. */
  registerHandler(handler: AnyHandler): void {
    if (this.handlers[handler.kind]) throw new Error(`a handler for ${handler.kind} is already registered`);
    this.handlers[handler.kind] = handler;
  }

  // The kind inside the proposal selects the handler; the handler's own schema validates the rest.
  private parseProposal(raw: unknown): { handler: AnyHandler; proposal: AcademicChangeProposal } {
    const parsed = parseAcademicChangeProposal(raw);
    if (!parsed.ok) throw new ValidationError(parsed.message, { issues: parsed.issues });
    return { handler: this.handlers[parsed.value.kind]!, proposal: parsed.value };
  }

  // =========================================================================
  // Preview
  // =========================================================================

  async preview(authCtx: AuthContext, raw: unknown): Promise<AcademicChangePreviewResponse> {
    const { handler, proposal } = this.parseProposal(raw);
    const role = await this.requireChangeRole(authCtx, handler.kind);
    return withTenant(authCtx.schoolId, async (db) => {
      const prepared = await handler.analyse(db, proposal);
      const operationId = newId();
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);

      // An older unused preview from the same person is replaced, so only one
      // live confirmation token exists per person and kind.
      await db.academicChangeOperation.updateMany({
        where: { actorId: authCtx.userId, kind: handler.kind, status: "PREVIEWED" },
        data: { status: "EXPIRED" },
      });
      await db.academicChangeOperation.create({
        data: {
          id: operationId,
          schoolId: authCtx.schoolId,
          kind: handler.kind,
          status: "PREVIEWED",
          riskLevel: prepared.riskLevel,
          actorId: authCtx.userId,
          actorRole: role,
          proposal: proposal as unknown as Prisma.InputJsonValue,
          proposalHash: prepared.proposalHash,
          baseRevisionId: prepared.baseRef,
          impact: prepared.impact as unknown as Prisma.InputJsonValue,
          impactFingerprint: prepared.fingerprint,
          confirmation: prepared.confirmation as unknown as Prisma.InputJsonValue,
          tokenHash: bindToken({ operationId, schoolId: authCtx.schoolId, actorId: authCtx.userId, kind: handler.kind, proposalHash: prepared.proposalHash, baseRevisionId: prepared.baseRef, fingerprint: prepared.fingerprint, token }),
          tokenExpiresAt: expiresAt,
        },
      });
      return {
        operationId,
        kind: handler.kind as AcademicChangePreviewResponse["kind"],
        status: "PREVIEWED" as const,
        riskLevel: prepared.riskLevel,
        impact: prepared.impact,
        confirmation: prepared.confirmation,
        confirmationToken: token,
        expiresAt: expiresAt.toISOString(),
        executable: prepared.impact.blockers.length === 0,
      };
    });
  }

  async previewRestore(authCtx: AuthContext, snapshotId: string): Promise<AcademicRestorePreview> {
    const role = await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const analysis = await analyseRestore(db, snapshotId);
      if (!analysis) throw new NotFoundError("That snapshot could not be found.");
      const operationId = newId();
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
      const confirmation: ConfirmationRequirements = analysis.dangerous
        ? { typedPhrase: "RESTORE ACADEMIC SNAPSHOT", acknowledgementRequired: true, reasonRequired: true, reauthenticationRequired: true }
        : { typedPhrase: null, acknowledgementRequired: true, reasonRequired: false, reauthenticationRequired: false };
      const proposal = { kind: "SNAPSHOT_RESTORE", snapshotId };
      const proposalHash = hashOf(proposal);
      await db.academicChangeOperation.updateMany({
        where: { actorId: authCtx.userId, kind: "SNAPSHOT_RESTORE", status: "PREVIEWED" },
        data: { status: "EXPIRED" },
      });
      await db.academicChangeOperation.create({
        data: {
          id: operationId,
          schoolId: authCtx.schoolId,
          kind: "SNAPSHOT_RESTORE",
          status: "PREVIEWED",
          riskLevel: analysis.dangerous ? "DANGER_ZONE" : "SIGNIFICANT",
          actorId: authCtx.userId,
          actorRole: role,
          proposal,
          proposalHash,
          baseRevisionId: snapshotId,
          impact: { counts: analysis.willRestore, conflicts: analysis.conflicts } as unknown as Prisma.InputJsonValue,
          impactFingerprint: analysis.fingerprint,
          confirmation: confirmation as unknown as Prisma.InputJsonValue,
          tokenHash: bindToken({ operationId, schoolId: authCtx.schoolId, actorId: authCtx.userId, kind: "SNAPSHOT_RESTORE", proposalHash, baseRevisionId: snapshotId, fingerprint: analysis.fingerprint, token }),
          tokenExpiresAt: expiresAt,
        },
      });
      return {
        operationId,
        snapshotId,
        restorable: analysis.conflicts.length === 0,
        conflicts: analysis.conflicts,
        willRestore: analysis.willRestore,
        willPreserve: analysis.willPreserve,
        willSkip: analysis.willSkip,
        confirmation,
        confirmationToken: token,
        expiresAt: expiresAt.toISOString(),
      };
    });
  }

  // =========================================================================
  // Execute (grading change or snapshot restore: one pipeline)
  // =========================================================================

  async execute(authCtx: AuthContext, operationId: string, input: ExecuteAcademicChangeInput, reqCtx: RequestContext): Promise<AcademicOperationDto> {
    const op = await withTenant(authCtx.schoolId, (db) => db.academicChangeOperation.findUnique({ where: { id: operationId } }));
    // Someone else's preview looks the same as a missing one.
    if (!op || op.actorId !== authCtx.userId) throw new NotFoundError("That preview could not be found. Preview the change again.");
    const role = await this.requireChangeRole(authCtx, op.kind);

    if (op.idempotencyKey === input.idempotencyKey && op.status === "COMPLETED") return toOperationDto(op);
    if (op.status !== "PREVIEWED") {
      throw new ConflictError("PREVIEW_ALREADY_USED", "This preview has already been used or replaced. Preview the change again.");
    }
    if (op.tokenExpiresAt.getTime() <= Date.now()) {
      await withTenant(authCtx.schoolId, (db) => db.academicChangeOperation.updateMany({ where: { id: op.id, status: "PREVIEWED" }, data: { status: "EXPIRED" } }));
      throw new ConflictError("PREVIEW_EXPIRED", "This preview expired. Preview the change again so the numbers are current.");
    }
    const expected = bindToken({ operationId: op.id, schoolId: authCtx.schoolId, actorId: op.actorId, kind: op.kind, proposalHash: op.proposalHash, baseRevisionId: op.baseRevisionId, fingerprint: op.impactFingerprint, token: input.confirmationToken });
    if (!safeEqualHex(expected, op.tokenHash)) {
      throw new ForbiddenError("CONFIRMATION_TOKEN_INVALID", "The confirmation could not be verified. Preview the change again.");
    }

    // The requirements stored at preview time are the ones enforced; the client's
    // copy of them is never consulted.
    const req = op.confirmation as unknown as ConfirmationRequirements;
    if (req.typedPhrase && (input.typedPhrase ?? "").trim() !== req.typedPhrase) {
      throw new ValidationError("CONFIRMATION_PHRASE_MISMATCH", `Type ${req.typedPhrase} exactly to confirm.`);
    }
    if (req.acknowledgementRequired && input.acknowledgedConsequences !== true) {
      throw new ValidationError("ACKNOWLEDGEMENT_REQUIRED", "Confirm that you understand the consequences listed in the preview.");
    }
    if (req.reasonRequired && !input.reason) {
      throw new ValidationError("REASON_REQUIRED", "Give a short reason for this change. It is kept in the audit trail.");
    }
    if (req.reauthenticationRequired) await this.assertReauthenticated(authCtx, input.currentPassword);

    const method = req.reauthenticationRequired ? "TYPED_PHRASE_REAUTH" : req.typedPhrase ? "TYPED_PHRASE" : req.acknowledgementRequired ? "ACKNOWLEDGED" : "NONE";

    if (input.mode === "ASYNC") return this.queue(authCtx, op, method, input);

    try {
      const done = await withTenant(
        authCtx.schoolId,
        async (db) => {
          if (!(await tryLockAcademicConfigExclusive(db, authCtx.schoolId))) {
            throw new ConflictError("CHANGE_IN_PROGRESS", "Another academic change is running for this school. Wait for it to finish, then preview again.");
          }
          // Claim the preview: single use, decided by the database.
          const claimed = await db.academicChangeOperation.updateMany({
            where: { id: op.id, status: "PREVIEWED", tokenUsedAt: null },
            data: { status: "EXECUTING", tokenUsedAt: new Date(), idempotencyKey: input.idempotencyKey, confirmedBy: authCtx.userId, confirmationMethod: method, reason: input.reason ?? null, executedAt: new Date(), progress: { phase: "STARTING", done: 0, total: 1 } },
          });
          if (claimed.count !== 1) throw new ConflictError("PREVIEW_ALREADY_USED", "This preview has already been used. Preview the change again.");

          const { result, snapshotId } = await this.commitOperation(db, { schoolId: authCtx.schoolId, userId: authCtx.userId }, role, op, method, input.reason ?? null, reqCtx);
          return db.academicChangeOperation.update({
            where: { id: op.id },
            data: { status: "COMPLETED", result: result as Prisma.InputJsonValue, snapshotId, completedAt: new Date(), progress: { phase: "DONE", done: 1, total: 1 } },
          });
        },
        { timeoutMs: EXECUTE_TIMEOUT_MS },
      );
      return toOperationDto(done);
    } catch (err) {
      if (err instanceof BaseError) throw err;
      // An unexpected failure rolled the whole change back. Record it, and burn
      // the preview so a retry starts from a fresh look at the data.
      this.logger.error(`academic change ${operationId} failed: ${(err as Error).message}`);
      await withTenant(authCtx.schoolId, (db) =>
        db.academicChangeOperation.updateMany({
          where: { id: op.id, status: "PREVIEWED" },
          data: { status: "FAILED", errorCode: "EXECUTION_FAILED", tokenUsedAt: new Date(), completedAt: new Date(), result: { rolledBack: true } },
        }),
      ).catch(() => undefined);
      await withTenant(authCtx.schoolId, (db) =>
        this.audit(db, authCtx, reqCtx, "academic-change.failed", op.id, { operationId: op.id, kind: op.kind, outcome: "FAILED_ROLLED_BACK" }),
      ).catch(() => undefined);
      throw new ConflictError("EXECUTION_FAILED", "The change could not be completed and nothing was changed. Preview it again, and contact support if it keeps failing.");
    }
  }

  // ASYNC: the confirmation is verified now, with the person present (typed
  // phrase, acknowledgement, reason, password), and the preview is claimed
  // single-use; the work then runs in the background (AcademicExecutionService).
  // One open operation per school at a time.
  private async queue(
    authCtx: AuthContext,
    op: Prisma.AcademicChangeOperationGetPayload<object>,
    method: string,
    input: ExecuteAcademicChangeInput,
  ): Promise<AcademicOperationDto> {
    const queued = await withTenant(authCtx.schoolId, async (db) => {
      // schools has no RLS: this flag only tells the recovery sweep where to look.
      await db.school.update({ where: { id: authCtx.schoolId }, data: { academicWorkPending: true } });
      const open = await db.academicChangeOperation.count({ where: { id: { not: op.id }, status: { in: ["QUEUED", "STAGING", "READY", "COMMITTING", "EXECUTING"] } } });
      if (open > 0) throw new ConflictError("CHANGE_IN_PROGRESS", "Another academic change is queued or running for this school. Wait for it to finish, then preview again.");
      const claimed = await db.academicChangeOperation.updateMany({
        where: { id: op.id, status: "PREVIEWED", tokenUsedAt: null },
        data: {
          status: "QUEUED", executionMode: "ASYNC", tokenUsedAt: new Date(), idempotencyKey: input.idempotencyKey, confirmedBy: authCtx.userId,
          confirmationMethod: method, reason: input.reason ?? null, executedAt: new Date(), progress: { phase: "QUEUED", done: 0, total: 1 },
        },
      });
      if (claimed.count !== 1) throw new ConflictError("PREVIEW_ALREADY_USED", "This preview has already been used. Preview the change again.");
      return db.academicChangeOperation.findUniqueOrThrow({ where: { id: op.id } });
    });
    this.onQueued?.(authCtx.schoolId, op.id);
    return toOperationDto(queued);
  }

  // The body every execution path shares: re-analyse under the exclusive lock the
  // caller already holds, refuse if anything moved since the preview, apply,
  // audit. Runs inside the caller's transaction, so success and the COMPLETED
  // mark commit together or not at all.
  async commitOperation(
    db: TenantDb,
    actor: { schoolId: string; userId: string },
    role: string,
    op: Prisma.AcademicChangeOperationGetPayload<object>,
    method: string,
    reason: string | null,
    reqCtx: RequestContext,
  ): Promise<{ result: Record<string, unknown>; snapshotId: string | null }> {
      let result: Record<string, unknown>;
      let snapshotId: string | null = null;
      const handler = this.handlers[op.kind];
      if (handler) {
        const proposal = handler.parse(op.proposal);
        const prepared = await handler.analyse(db, proposal);
        if (prepared.fingerprint !== op.impactFingerprint || prepared.riskLevel !== op.riskLevel) {
          throw new ConflictError("PREVIEW_STALE", "Scores, results or settings changed since you previewed. Preview again to see the current impact.");
        }
        if (prepared.impact.blockers.length > 0) {
          throw new ConflictError("CHANGE_BLOCKED", prepared.impact.blockers.map((b) => b.message).join(" "), { blockers: prepared.impact.blockers });
        }
        const applied = await handler.apply(db, { schoolId: actor.schoolId, actorId: actor.userId, operationId: op.id, retentionDays: snapshotRetentionDays(), reason }, proposal, prepared);
        snapshotId = applied.snapshotId;
        result = applied.result;
        await this.audit(db, actor, reqCtx, applied.auditAction, op.id, {
          operationId: op.id,
          actorRole: role,
          riskLevel: prepared.riskLevel,
          confirmationMethod: method,
          reason: reason,
          ...applied.audit,
          impactSummary: prepared.impact.counts,
          snapshotId,
          outcome: "COMPLETED",
        });
      } else {
        const snapshotRef = (op.proposal as { snapshotId: string }).snapshotId;
        const analysis = await analyseRestore(db, snapshotRef);
        if (!analysis) throw new NotFoundError("That snapshot could not be found.");
        if (analysis.fingerprint !== op.impactFingerprint) throw new ConflictError("PREVIEW_STALE", "Something changed since you previewed the restore. Preview again.");
        if (analysis.conflicts.length > 0) {
          throw new ConflictError("RESTORE_CONFLICT", analysis.conflicts.map((c) => c.message).join(" "), { conflicts: analysis.conflicts });
        }
        const restored = await applyRestore(db, actor.schoolId, analysis, actor.userId, op.id);
        snapshotId = snapshotRef;
        result = restored as unknown as Record<string, unknown>;
        await this.audit(db, actor, reqCtx, "academic-change.snapshot.restore", op.id, {
          operationId: op.id,
          actorRole: role,
          snapshotId: snapshotRef,
          confirmationMethod: method,
          reason: reason,
          outcome: "COMPLETED",
          restored,
        });
      }
    return { result, snapshotId };
  }

  // =========================================================================
  // Direct application of a ROUTINE change (legacy PUT /grading-scheme/components)
  // =========================================================================

  // Applies a grading change immediately, with no confirmation step, but ONLY
  // when it is ROUTINE (nothing existing is touched) and has no blockers.
  // Anything else answers 409 ACADEMIC_CHANGE_REQUIRES_REVIEW with the impact, so
  // the caller moves to the reviewed flow. Writes the same operation, snapshot
  // and audit rows as a confirmed change.
  async applyRoutine(authCtx: AuthContext, raw: unknown, reqCtx: RequestContext): Promise<AcademicOperationDto> {
    const { handler, proposal } = this.parseProposal(raw);
    const role = await this.requireChangeRole(authCtx, handler.kind);
    const op = await withTenant(
      authCtx.schoolId,
      async (db) => {
        if (!(await tryLockAcademicConfigExclusive(db, authCtx.schoolId))) {
          throw new ConflictError("CHANGE_IN_PROGRESS", "Another academic change is running for this school. Wait for it to finish, then try again.");
        }
        const prepared = await handler.analyse(db, proposal);
        if (prepared.riskLevel !== "ROUTINE" || prepared.impact.blockers.length > 0) {
          throw new ConflictError(
            "ACADEMIC_CHANGE_REQUIRES_REVIEW",
            "This school already has scores or results this change would affect. Review the impact and confirm the change in the settings editor.",
            { riskLevel: prepared.riskLevel, counts: prepared.impact.counts, blockers: prepared.impact.blockers },
          );
        }
        const operationId = newId();
        // The operation row exists before the change so rows it creates can name it.
        const now = new Date();
        await db.academicChangeOperation.create({
          data: {
            id: operationId, schoolId: authCtx.schoolId, kind: handler.kind, status: "EXECUTING", riskLevel: "ROUTINE",
            actorId: authCtx.userId, actorRole: role, proposal: proposal as unknown as Prisma.InputJsonValue, proposalHash: prepared.proposalHash,
            baseRevisionId: prepared.baseRef, impact: prepared.impact as unknown as Prisma.InputJsonValue, impactFingerprint: prepared.fingerprint,
            confirmation: NO_CONFIRMATION as unknown as Prisma.InputJsonValue, tokenHash: "direct", tokenExpiresAt: now, tokenUsedAt: now,
            confirmedBy: authCtx.userId, confirmationMethod: "NONE", executedAt: now,
          },
        });
        const applied = await handler.apply(db, { schoolId: authCtx.schoolId, actorId: authCtx.userId, operationId, retentionDays: snapshotRetentionDays(), reason: null }, proposal, prepared);
        const row = await db.academicChangeOperation.update({
          where: { id: operationId },
          data: { status: "COMPLETED", snapshotId: applied.snapshotId, result: applied.result as Prisma.InputJsonValue, completedAt: new Date() },
        });
        await this.audit(db, authCtx, reqCtx, applied.auditAction, operationId, {
          operationId, actorRole: role, riskLevel: "ROUTINE", confirmationMethod: "NONE",
          ...applied.audit, impactSummary: prepared.impact.counts, snapshotId: applied.snapshotId, outcome: "COMPLETED",
        });
        return row;
      },
      { timeoutMs: EXECUTE_TIMEOUT_MS },
    );
    return toOperationDto(op);
  }

  // =========================================================================
  // Reads
  // =========================================================================

  async get(authCtx: AuthContext, id: string): Promise<AcademicOperationDto> {
    const roles = await getActiveUserRoleKeys(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const op = await db.academicChangeOperation.findUnique({ where: { id } });
      if (!op) throw new NotFoundError("That change could not be found.");
      if (!canRunAcademicChangeKind(roles, op.kind)) {
        throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
      }
      return toOperationDto(op);
    });
  }

  async cardVersions(authCtx: AuthContext, reportCardId: string): Promise<ReportCardRevisionHistoryDto> {
    await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const card = await db.reportCard.findUnique({ where: { id: reportCardId }, select: { id: true, status: true, revisionNumber: true } });
      if (!card) throw new NotFoundError("That report card could not be found.");
      const saved = await db.reportCardRevision.findMany({
        where: { reportCardId }, orderBy: { revisionNumber: "asc" },
        select: { revisionNumber: true, status: true, wasIssued: true, archivedAt: true, reason: true, operationId: true },
      });
      return {
        reportCardId, currentRevision: card.revisionNumber,
        versions: [
          ...saved.map((r) => ({ revisionNumber: r.revisionNumber, state: "SUPERSEDED" as const, status: r.status, issued: r.wasIssued, archivedAt: r.archivedAt.toISOString(), reason: r.reason, operationId: r.operationId })),
          { revisionNumber: card.revisionNumber, state: "CURRENT" as const, status: card.status, issued: card.status === "RELEASED", archivedAt: null, reason: null, operationId: null },
        ],
      };
    });
  }

  async listGradingOverrides(authCtx: AuthContext, opts: { includeEnded?: boolean } = {}): Promise<GradingOverrideDto[]> {
    await this.requireChangeRole(authCtx, "GRADING_OVERRIDE_CHANGE");
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.gradingOverride.findMany({ where: opts.includeEnded ? {} : { active: true }, orderBy: [{ createdAt: "desc" }] });
      const [years, terms, levels, subjects, revisions] = await Promise.all([
        db.academicYear.findMany({ select: { id: true, label: true } }),
        db.term.findMany({ select: { id: true, name: true } }),
        db.classLevel.findMany({ select: { id: true, name: true } }),
        db.subject.findMany({ select: { id: true, name: true } }),
        db.gradingSchemeRevision.findMany({ select: { id: true, version: true, summary: true } }),
      ]);
      const by = <T extends { id: string }>(list: T[]) => new Map(list.map((x) => [x.id, x]));
      const y = by(years), t = by(terms), l = by(levels), sj = by(subjects), r = by(revisions);
      return rows.map((o) => ({
        id: o.id,
        scope: {
          academicYearId: o.academicYearId, academicYearLabel: o.academicYearId ? (y.get(o.academicYearId)?.label ?? null) : null,
          termId: o.termId, termName: o.termId ? (t.get(o.termId)?.name ?? null) : null,
          classLevelId: o.classLevelId, classLevelName: o.classLevelId ? (l.get(o.classLevelId)?.name ?? null) : null,
          subjectId: o.subjectId, subjectName: o.subjectId ? (sj.get(o.subjectId)?.name ?? null) : null,
        },
        version: o.version, active: o.active, revisionId: o.revisionId,
        revisionVersion: r.get(o.revisionId)?.version ?? 0, revisionSummary: r.get(o.revisionId)?.summary ?? "",
        reason: o.reason, operationId: o.operationId, createdAt: o.createdAt, endedAt: o.endedAt, specificity: overrideSpecificity(o),
      }));
    });
  }

  async list(authCtx: AuthContext, query: AcademicChangeListQuery): Promise<AcademicOperationDto[]> {
    const roles = await getActiveUserRoleKeys(authCtx);
    const isOwnerAdmin = roles.includes("owner") || roles.includes("admin");
    if (!isOwnerAdmin && !roles.some((k) => (GRADING_CHANGE_WRITE_ROLES as readonly string[]).includes(k))) {
      throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.academicChangeOperation.findMany({
        where: { ...(query.status ? { status: query.status } : {}), ...(query.kind ? { kind: query.kind } : {}), ...(!isOwnerAdmin ? { kind: { in: [...GRADING_CHANGE_KINDS] } } : {}), NOT: { status: "PREVIEWED" } },
        orderBy: { createdAt: "desc" },
        take: query.limit,
      });
      return rows.map(toOperationDto);
    });
  }

  async listSnapshots(authCtx: AuthContext): Promise<AcademicSnapshotDto[]> {
    await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.academicSnapshot.findMany({ orderBy: { createdAt: "desc" }, take: 100 });
      return rows.map(toSnapshotDto);
    });
  }

  async getSnapshot(authCtx: AuthContext, id: string): Promise<AcademicSnapshotDto> {
    await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.academicSnapshot.findUnique({ where: { id } });
      if (!row) throw new NotFoundError("That snapshot could not be found.");
      return toSnapshotDto(row);
    });
  }

  // =========================================================================
  // Internals
  // =========================================================================

  /** Kind-aware gate: grading kinds admit Principal/Head/Exam; the rest owner/admin. Returns the acting role key for the audit/operation row. */
  private async requireChangeRole(authCtx: AuthContext, kind: string): Promise<string> {
    const roles = await getActiveUserRoleKeys(authCtx);
    if (!canRunAcademicChangeKind(roles, kind)) {
      throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
    }
    return GRADING_CHANGE_WRITE_ROLES.find((k) => roles.includes(k)) ?? "admin";
  }

  private async requireAdminRole(authCtx: AuthContext): Promise<"owner" | "admin"> {
    const roles = await getActiveUserRoleKeys(authCtx);
    if (roles.includes("owner")) return "owner";
    if (roles.includes("admin")) return "admin";
    throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
  }

  private assertReauthenticated = assertReauthenticated;

  private async audit(db: TenantDb, authCtx: { schoolId: string; userId: string }, reqCtx: RequestContext, action: string, entityId: string, metadata: Record<string, unknown>): Promise<void> {
    await db.auditLog.create({
      data: { schoolId: authCtx.schoolId, userId: authCtx.userId, action, entityType: "academic_change", entityId, ipAddress: reqCtx.ipAddress, metadata: metadata as Prisma.InputJsonValue },
    });
  }
}

// Exposed so the legacy PUT /grading-scheme/components can reuse the very same
// lock when it applies a routine change directly.
export { lockAcademicConfigExclusive };

export function toOperationDto(op: Prisma.AcademicChangeOperationGetPayload<object>): AcademicOperationDto {
  const impact = op.impact as { counts?: AcademicImpactCounts };
  const proposal = op.proposal as { existingScores?: { strategy?: string }; existingResults?: { strategy?: string } };
  return {
    id: op.id,
    kind: op.kind as AcademicOperationDto["kind"],
    status: op.status as AcademicOperationDto["status"],
    riskLevel: op.riskLevel as AcademicOperationDto["riskLevel"],
    actorId: op.actorId,
    actorRole: op.actorRole,
    reason: op.reason,
    confirmationMethod: op.confirmationMethod,
    impactSummary: (impact.counts ?? {}) as AcademicImpactCounts,
    strategy: proposal.existingScores?.strategy ?? proposal.existingResults?.strategy ?? null,
    snapshotId: op.snapshotId,
    progress: (op.progress as AcademicOperationDto["progress"]) ?? null,
    executionMode: op.executionMode as "SYNC" | "ASYNC",
    attempts: op.attempts,
    maxAttempts: op.maxAttempts,
    nextAttemptAt: op.nextAttemptAt?.toISOString() ?? null,
    cancelRequestedAt: op.cancelRequestedAt?.toISOString() ?? null,
    failure: (op.failure as AcademicOperationDto["failure"]) ?? null,
    result: (op.result as Record<string, unknown> | null) ?? null,
    errorCode: op.errorCode,
    createdAt: op.createdAt.toISOString(),
    executedAt: op.executedAt?.toISOString() ?? null,
    completedAt: op.completedAt?.toISOString() ?? null,
    tokenExpiresAt: op.tokenExpiresAt.toISOString(),
  };
}

function toSnapshotDto(row: Prisma.AcademicSnapshotGetPayload<object>): AcademicSnapshotDto {
  const next = row.newState as { revisionId?: string; defaultRevisionId?: string };
  const prev = row.previousState as { defaultRevisionId?: string };
  const recoverable = row.status === "AVAILABLE";
  return {
    id: row.id,
    operationId: row.operationId,
    description: row.description,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    status: row.status as AcademicSnapshotDto["status"],
    recoverable,
    unavailableReason: recoverable ? null : row.status === "RESTORED" ? "Already restored." : "No longer available.",
    affectedTermIds: ((row.scope as { termIds?: string[] }).termIds ?? []),
    rowCount: row.rowCount,
    previousRevisionId: prev.defaultRevisionId ?? null,
    newRevisionId: next.revisionId ?? null,
    restoredAt: row.restoredAt?.toISOString() ?? null,
  };
}

export { NO_CONFIRMATION };
