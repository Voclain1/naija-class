import { randomBytes, timingSafeEqual } from "node:crypto";

import { Injectable, Logger } from "@nestjs/common";

import { Prisma, withTenant } from "@school-kit/db";
import {
  BaseError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  gradingChangeProposalSchema,
  type AcademicChangeListQuery,
  type AcademicChangePreviewResponse,
  type AcademicImpactCounts,
  type AcademicOperationDto,
  type AcademicRestorePreview,
  type AcademicSnapshotDto,
  type ConfirmationRequirements,
  type ExecuteAcademicChangeInput,
  type GradingChangeProposal,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import * as password from "../../common/auth/password";
import { getActiveUserRoleKeys } from "../../common/auth/role-check";
import { AggregationService } from "../assessment/aggregation.service";
import { lockAcademicConfigExclusive, tryLockAcademicConfigExclusive, type TenantDb } from "../grading/grading-resolution";
import { analyseGradingChange, newId } from "./grading-change.analysis";
import { applyGradingChange } from "./grading-change.apply";
import { hashOf, sha256Hex } from "./grading-change.rules";
import { analyseRestore, applyRestore } from "./snapshot-restore";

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

  constructor(private readonly aggregation: AggregationService) {}

  // =========================================================================
  // Preview
  // =========================================================================

  async preview(authCtx: AuthContext, input: GradingChangeProposal): Promise<AcademicChangePreviewResponse> {
    const role = await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const analysis = await analyseGradingChange(db, input);
      const operationId = newId();
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);

      // An older unused preview from the same person is replaced, so only one
      // live confirmation token exists per person and kind.
      await db.academicChangeOperation.updateMany({
        where: { actorId: authCtx.userId, kind: "GRADING_SCHEME_CHANGE", status: "PREVIEWED" },
        data: { status: "EXPIRED" },
      });
      await db.academicChangeOperation.create({
        data: {
          id: operationId,
          schoolId: authCtx.schoolId,
          kind: "GRADING_SCHEME_CHANGE",
          status: "PREVIEWED",
          riskLevel: analysis.riskLevel,
          actorId: authCtx.userId,
          actorRole: role,
          proposal: input as unknown as Prisma.InputJsonValue,
          proposalHash: analysis.proposalHash,
          baseRevisionId: analysis.baseRevisionId,
          impact: analysis.impact as unknown as Prisma.InputJsonValue,
          impactFingerprint: analysis.fingerprint,
          confirmation: analysis.confirmation as unknown as Prisma.InputJsonValue,
          tokenHash: bindToken({ operationId, schoolId: authCtx.schoolId, actorId: authCtx.userId, kind: "GRADING_SCHEME_CHANGE", proposalHash: analysis.proposalHash, baseRevisionId: analysis.baseRevisionId, fingerprint: analysis.fingerprint, token }),
          tokenExpiresAt: expiresAt,
        },
      });
      return {
        operationId,
        kind: "GRADING_SCHEME_CHANGE" as const,
        status: "PREVIEWED" as const,
        riskLevel: analysis.riskLevel,
        impact: analysis.impact,
        confirmation: analysis.confirmation,
        confirmationToken: token,
        expiresAt: expiresAt.toISOString(),
        executable: analysis.impact.blockers.length === 0,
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
    const role = await this.requireAdminRole(authCtx);

    const op = await withTenant(authCtx.schoolId, (db) => db.academicChangeOperation.findUnique({ where: { id: operationId } }));
    // Someone else's preview looks the same as a missing one.
    if (!op || op.actorId !== authCtx.userId) throw new NotFoundError("That preview could not be found. Preview the change again.");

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

          let result: Record<string, unknown>;
          let snapshotId: string | null = null;
          let riskNow: string;
          if (op.kind === "GRADING_SCHEME_CHANGE") {
            const proposal = gradingChangeProposalSchema.parse(op.proposal);
            const analysis = await analyseGradingChange(db, proposal);
            if (analysis.fingerprint !== op.impactFingerprint || analysis.riskLevel !== op.riskLevel) {
              throw new ConflictError("PREVIEW_STALE", "Scores, results or settings changed since you previewed. Preview again to see the current impact.");
            }
            if (analysis.impact.blockers.length > 0) {
              throw new ConflictError("CHANGE_BLOCKED", analysis.impact.blockers.map((b) => b.message).join(" "), { blockers: analysis.impact.blockers });
            }
            const applied = await applyGradingChange(db, { schoolId: authCtx.schoolId, actorId: authCtx.userId, operationId: op.id, proposal, analysis, aggregation: this.aggregation, retentionDays: snapshotRetentionDays() });
            snapshotId = applied.snapshotId;
            result = applied as unknown as Record<string, unknown>;
            riskNow = analysis.riskLevel;
            await this.audit(db, authCtx, reqCtx, "academic-change.grading-scheme.execute", op.id, {
              operationId: op.id,
              actorRole: role,
              riskLevel: analysis.riskLevel,
              confirmationMethod: method,
              reason: input.reason ?? null,
              previousConfiguration: { revisionId: analysis.baseRevisionId, version: analysis.baseVersion, summary: analysis.baseSummary },
              newConfiguration: { revisionId: applied.newRevisionId, version: applied.newVersion, summary: analysis.newSummary },
              strategy: analysis.strategy,
              target: proposal.target.type,
              impactSummary: analysis.impact.counts,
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
            const restored = await applyRestore(db, authCtx.schoolId, analysis, authCtx.userId);
            snapshotId = snapshotRef;
            result = restored as unknown as Record<string, unknown>;
            riskNow = op.riskLevel;
            await this.audit(db, authCtx, reqCtx, "academic-change.snapshot.restore", op.id, {
              operationId: op.id,
              actorRole: role,
              snapshotId: snapshotRef,
              confirmationMethod: method,
              reason: input.reason ?? null,
              outcome: "COMPLETED",
              restored,
            });
          }
          void riskNow;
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

  // =========================================================================
  // Direct application of a ROUTINE change (legacy PUT /grading-scheme/components)
  // =========================================================================

  // Applies a grading change immediately, with no confirmation step, but ONLY
  // when it is ROUTINE (nothing existing is touched) and has no blockers.
  // Anything else answers 409 ACADEMIC_CHANGE_REQUIRES_REVIEW with the impact, so
  // the caller moves to the reviewed flow. Writes the same operation, snapshot
  // and audit rows as a confirmed change.
  async applyRoutine(authCtx: AuthContext, proposal: GradingChangeProposal, reqCtx: RequestContext): Promise<AcademicOperationDto> {
    const role = await this.requireAdminRole(authCtx);
    const checked = gradingChangeProposalSchema.safeParse(proposal);
    if (!checked.success) {
      throw new ValidationError(checked.error.issues[0]?.message ?? "That grading scheme is not valid.", {
        issues: checked.error.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })),
      });
    }
    const parsed = checked.data;
    const op = await withTenant(
      authCtx.schoolId,
      async (db) => {
        if (!(await tryLockAcademicConfigExclusive(db, authCtx.schoolId))) {
          throw new ConflictError("CHANGE_IN_PROGRESS", "Another academic change is running for this school. Wait for it to finish, then try again.");
        }
        const analysis = await analyseGradingChange(db, parsed);
        if (analysis.riskLevel !== "ROUTINE" || analysis.impact.blockers.length > 0) {
          throw new ConflictError(
            "ACADEMIC_CHANGE_REQUIRES_REVIEW",
            "This school already has scores or results this change would affect. Review the impact and confirm the change in the grading scheme editor.",
            { riskLevel: analysis.riskLevel, counts: analysis.impact.counts, blockers: analysis.impact.blockers },
          );
        }
        const operationId = newId();
        const applied = await applyGradingChange(db, { schoolId: authCtx.schoolId, actorId: authCtx.userId, operationId, proposal: parsed, analysis, aggregation: this.aggregation, retentionDays: snapshotRetentionDays() });
        const now = new Date();
        const row = await db.academicChangeOperation.create({
          data: {
            id: operationId,
            schoolId: authCtx.schoolId,
            kind: "GRADING_SCHEME_CHANGE",
            status: "COMPLETED",
            riskLevel: "ROUTINE",
            actorId: authCtx.userId,
            actorRole: role,
            proposal: parsed as unknown as Prisma.InputJsonValue,
            proposalHash: analysis.proposalHash,
            baseRevisionId: analysis.baseRevisionId,
            impact: analysis.impact as unknown as Prisma.InputJsonValue,
            impactFingerprint: analysis.fingerprint,
            confirmation: NO_CONFIRMATION as unknown as Prisma.InputJsonValue,
            tokenHash: "direct",
            tokenExpiresAt: now,
            tokenUsedAt: now,
            confirmedBy: authCtx.userId,
            confirmationMethod: "NONE",
            snapshotId: applied.snapshotId,
            result: applied as unknown as Prisma.InputJsonValue,
            executedAt: now,
            completedAt: now,
          },
        });
        await this.audit(db, authCtx, reqCtx, "academic-change.grading-scheme.execute", operationId, {
          operationId,
          actorRole: role,
          riskLevel: "ROUTINE",
          confirmationMethod: "NONE",
          previousConfiguration: { revisionId: analysis.baseRevisionId, version: analysis.baseVersion, summary: analysis.baseSummary },
          newConfiguration: { revisionId: applied.newRevisionId, version: applied.newVersion, summary: analysis.newSummary },
          strategy: analysis.strategy,
          impactSummary: analysis.impact.counts,
          snapshotId: applied.snapshotId,
          outcome: "COMPLETED",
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
    await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const op = await db.academicChangeOperation.findUnique({ where: { id } });
      if (!op) throw new NotFoundError("That change could not be found.");
      return toOperationDto(op);
    });
  }

  async list(authCtx: AuthContext, query: AcademicChangeListQuery): Promise<AcademicOperationDto[]> {
    await this.requireAdminRole(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.academicChangeOperation.findMany({
        where: { ...(query.status ? { status: query.status } : {}), ...(query.kind ? { kind: query.kind } : {}), NOT: { status: "PREVIEWED" } },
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

  private async requireAdminRole(authCtx: AuthContext): Promise<"owner" | "admin"> {
    const roles = await getActiveUserRoleKeys(authCtx);
    if (roles.includes("owner")) return "owner";
    if (roles.includes("admin")) return "admin";
    throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
  }

  private async assertReauthenticated(authCtx: AuthContext, currentPassword: string | undefined): Promise<void> {
    const fail = (): never => {
      throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Enter your current password to confirm this change.");
    };
    if (!currentPassword) return fail();
    const user = await withTenant(authCtx.schoolId, (db) =>
      db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true, isActive: true } }),
    );
    if (!user?.isActive || !user.passwordHash) return fail();
    const ok = await password.verifyPassword(user.passwordHash, currentPassword).catch(() => false);
    if (!ok) fail();
  }

  private async audit(db: TenantDb, authCtx: AuthContext, reqCtx: RequestContext, action: string, entityId: string, metadata: Record<string, unknown>): Promise<void> {
    await db.auditLog.create({
      data: { schoolId: authCtx.schoolId, userId: authCtx.userId, action, entityType: "academic_change", entityId, ipAddress: reqCtx.ipAddress, metadata: metadata as Prisma.InputJsonValue },
    });
  }
}

// Exposed so the legacy PUT /grading-scheme/components can reuse the very same
// lock when it applies a routine change directly.
export { lockAcademicConfigExclusive };

function toOperationDto(op: Prisma.AcademicChangeOperationGetPayload<object>): AcademicOperationDto {
  const impact = op.impact as { counts?: AcademicImpactCounts };
  const proposal = op.proposal as { existingScores?: { strategy?: string } };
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
    strategy: proposal.existingScores?.strategy ?? null,
    snapshotId: op.snapshotId,
    progress: (op.progress as AcademicOperationDto["progress"]) ?? null,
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
