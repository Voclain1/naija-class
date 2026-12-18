import { hostname } from "node:os";

import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { Prisma, basePrisma, withTenant } from "@school-kit/db";
import { BaseError, ConflictError, ForbiddenError, NotFoundError, type AcademicOperationDto } from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { getActiveUserRoleKeys } from "../../common/auth/role-check";
import { AcademicChangesService, canRunAcademicChangeKind, toOperationDto } from "./academic-changes.service";

// Durable, restartable execution of academic changes (docs/modules/academic-execution.md).
//
//   QUEUED -> [STAGING] -> READY -> (COMMITTING) -> COMPLETED
//
// STAGING computes work ahead of time in many short transactions, writing only
// to the staged-rows side table, so nothing a reader can see changes. The one
// COMMIT transaction takes the school's exclusive lock, re-verifies the preview's
// fingerprint, applies (set-based, short), audits and marks COMPLETED together.
// Because COMPLETED is written in the commit transaction, "committing" is never
// durable: a crash mid-commit rolls back to READY, and a crash after it leaves
// COMPLETED. There is no partial visibility and no compensation to run.

const LEASE_MS = 90_000;
const COMMIT_TIMEOUT_MS = 120_000;
const DEFAULT_LOCK_WAIT_MS = 15_000;
const MAX_STAGE_CHUNKS = 100_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 5 * 60_000;

// Errors a person has to act on: retrying would produce the same answer.
function isFatal(err: unknown): boolean {
  return err instanceof BaseError;
}

function backoff(attempt: number): Date {
  return new Date(Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1)));
}

class Cancelled extends Error {}
class LeaseLost extends Error {}

export interface ExecutionOptions {
  /** Start an operation as soon as it is queued. Tests turn this off and drive `run` themselves. */
  autorun?: boolean;
  workerId?: string;
  /** How long the commit waits for the school's lock before it backs off and retries. */
  lockWaitMs?: number;
}

@Injectable()
export class AcademicExecutionService {
  private readonly logger = new Logger(AcademicExecutionService.name);
  private workerId = `${hostname()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
  private autorun = process.env.ACADEMIC_EXECUTION_AUTORUN !== "off";
  private lockWaitMs = DEFAULT_LOCK_WAIT_MS;
  private readonly running = new Set<string>();

  constructor(private readonly changes: AcademicChangesService) {
    this.changes.onQueued = (schoolId, operationId) => this.kick(schoolId, operationId);
  }

  /** For tests and for a second worker process: a distinct identity, and whether to start work at once. */
  configure(opts: ExecutionOptions): this {
    if (opts.workerId) this.workerId = opts.workerId;
    if (opts.autorun !== undefined) this.autorun = opts.autorun;
    if (opts.lockWaitMs !== undefined) this.lockWaitMs = Math.max(50, Math.floor(opts.lockWaitMs));
    return this;
  }

  private kick(schoolId: string, operationId: string): void {
    if (!this.autorun) return;
    setImmediate(() => {
      this.run(schoolId, operationId).catch(() => this.logger.error("Background academic change failed to start; details are on its operation record."));
    });
  }

  // Recovery: a restart, a lost lease or a due retry is picked up here. Only
  // schools flagged as having background work are visited.
  @Cron("*/1 * * * *")
  async recover(): Promise<void> {
    try {
      await this.sweep();
    } catch {
      this.logger.error("Recovery sweep of background academic changes failed; details omitted.");
    }
  }

  async sweep(): Promise<number> {
    const schools = await basePrisma.school.findMany({ where: { academicWorkPending: true }, select: { id: true } });
    let started = 0;
    for (const { id: schoolId } of schools) {
      const due = await withTenant(schoolId, (db) =>
        db.academicChangeOperation.findMany({
          where: {
            executionMode: "ASYNC",
            status: { in: ["QUEUED", "STAGING", "READY"] },
            OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }],
            AND: [{ OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] }],
          },
          select: { id: true },
          orderBy: { createdAt: "asc" },
        }),
      );
      for (const { id } of due) {
        await this.run(schoolId, id);
        started += 1;
      }
      const open = await withTenant(schoolId, (db) =>
        db.academicChangeOperation.count({ where: { executionMode: "ASYNC", status: { in: ["QUEUED", "STAGING", "READY", "COMMITTING"] } } }),
      );
      if (open === 0) {
        await withTenant(schoolId, (db) =>
          db.$executeRaw`DELETE FROM academic_change_staged_rows r USING academic_change_operations o
                          WHERE o.id = r.operation_id AND o.status IN ('COMPLETED', 'FAILED', 'CANCELLED', 'RESTORED')`,
        );
        await basePrisma.school.update({ where: { id: schoolId }, data: { academicWorkPending: false } });
      }
    }
    return started;
  }

  // Drives one operation as far as it can go in this process: stages, commits,
  // or records a retry or a failure. Safe to call from anywhere, any number of
  // times: the lease decides who works, the database decides what is true.
  async run(schoolId: string, operationId: string): Promise<AcademicOperationDto> {
    if (this.running.has(operationId)) return this.read(schoolId, operationId);
    this.running.add(operationId);
    try {
      const claimed = await this.claim(schoolId, operationId);
      if (!claimed) return this.read(schoolId, operationId);
      try {
        await this.drive(schoolId, operationId);
      } catch (err) {
        if (err instanceof Cancelled || err instanceof LeaseLost) {
          // Cancelled: already recorded. Lease lost: another worker owns it now.
        } else {
          await this.recordFailure(schoolId, operationId, err);
        }
      } finally {
        await this.release(schoolId, operationId);
      }
      return this.read(schoolId, operationId);
    } finally {
      this.running.delete(operationId);
    }
  }

  // ---- cancel -----------------------------------------------------------------------------

  async cancel(authCtx: AuthContext, operationId: string): Promise<AcademicOperationDto> {
    const roles = await getActiveUserRoleKeys(authCtx);
    const res = await withTenant(authCtx.schoolId, async (db) => {
      const op = await db.academicChangeOperation.findUnique({ where: { id: operationId } });
      if (!op) throw new NotFoundError("That change could not be found.");
      // Kind-aware, like preview/execute: a Principal/Head/Exam Officer may
      // cancel a grading change; other kinds stay owner/admin.
      if (!canRunAcademicChangeKind(roles, op.kind)) throw new ForbiddenError("You do not have permission to change the school's academic configuration.");
      // Atomic: wins only if the operation has not started its commit transaction.
      const flipped = await db.academicChangeOperation.updateMany({
        where: { id: operationId, status: { in: ["QUEUED", "STAGING", "READY"] } },
        data: { status: "CANCELLED", cancelRequestedAt: new Date(), cancelledAt: new Date(), completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, progress: { phase: "CANCELLED", done: 0, total: 1 } },
      });
      if (flipped.count !== 1) {
        throw new ConflictError("OPERATION_NOT_CANCELLABLE", "This change has already finished or is being applied, so it can no longer be cancelled. If it completed, restore its snapshot to undo it.");
      }
      await db.academicChangeStagedRow.deleteMany({ where: { operationId } });
      await db.auditLog.create({
        data: { schoolId: authCtx.schoolId, userId: authCtx.userId, action: "academic-change.cancelled", entityType: "academic_change", entityId: operationId, metadata: { operationId, kind: op.kind, previousStatus: op.status } as Prisma.InputJsonValue },
      });
      return db.academicChangeOperation.findUniqueOrThrow({ where: { id: operationId } });
    });
    return toOperationDto(res);
  }

  // ---- internals --------------------------------------------------------------------------

  private async read(schoolId: string, operationId: string): Promise<AcademicOperationDto> {
    return withTenant(schoolId, async (db) => toOperationDto(await db.academicChangeOperation.findUniqueOrThrow({ where: { id: operationId } })));
  }

  private async claim(schoolId: string, operationId: string): Promise<boolean> {
    return withTenant(schoolId, async (db) => {
      const now = new Date();
      const res = await db.academicChangeOperation.updateMany({
        where: {
          id: operationId,
          executionMode: "ASYNC",
          status: { in: ["QUEUED", "STAGING", "READY"] },
          AND: [{ OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: now } }] }, { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] }],
        },
        data: { leaseOwner: this.workerId, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), heartbeatAt: now },
      });
      return res.count === 1;
    });
  }

  private async release(schoolId: string, operationId: string): Promise<void> {
    await withTenant(schoolId, (db) => db.academicChangeOperation.updateMany({ where: { id: operationId, leaseOwner: this.workerId }, data: { leaseOwner: null, leaseExpiresAt: null } })).catch(() => undefined);
  }

  // Extends the lease and reports progress; throws if the lease is no longer ours or the change was cancelled.
  private async beat(db: Parameters<Parameters<typeof withTenant>[1]>[0], operationId: string, data: Prisma.AcademicChangeOperationUpdateManyMutationInput): Promise<void> {
    const res = await db.academicChangeOperation.updateMany({
      where: { id: operationId, leaseOwner: this.workerId, status: { in: ["QUEUED", "STAGING", "READY"] } },
      data: { ...data, heartbeatAt: new Date(), leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
    });
    if (res.count === 1) return;
    const now = await db.academicChangeOperation.findUnique({ where: { id: operationId }, select: { status: true } });
    throw now?.status === "CANCELLED" ? new Cancelled() : new LeaseLost();
  }

  private async drive(schoolId: string, operationId: string): Promise<void> {
    const op = await withTenant(schoolId, (db) => db.academicChangeOperation.findUniqueOrThrow({ where: { id: operationId } }));
    const handler = this.changes.getHandler(op.kind);
    if (!handler) throw new ConflictError("EXECUTION_FAILED", `no handler for ${op.kind}`);

    // ---- stage (optional): many short transactions, no exclusive lock, nothing live changes ----
    if (handler.stage && op.status !== "READY") {
      const proposal = handler.parse(op.proposal);
      let cursor: unknown = op.stageCursor ?? null;
      for (let chunk = 0; chunk < MAX_STAGE_CHUNKS; chunk += 1) {
        const out = await withTenant(schoolId, async (db) => {
          await this.beat(db, operationId, { status: "STAGING" });
          const r = await handler.stage!(db, { schoolId, operationId }, proposal, cursor);
          await this.beat(db, operationId, { stageCursor: (r.cursor ?? Prisma.DbNull) as Prisma.InputJsonValue, progress: { phase: "STAGING", done: r.progress.done, total: r.progress.total } });
          return r;
        });
        cursor = out.cursor;
        if (out.done) break;
      }
      await withTenant(schoolId, (db) => this.beat(db, operationId, { status: "READY", progress: { phase: "READY", done: 0, total: 1 } }));
    } else if (op.status !== "READY") {
      await withTenant(schoolId, (db) => this.beat(db, operationId, { status: "READY", progress: { phase: "READY", done: 0, total: 1 } }));
    }

    // ---- commit: one short transaction under the school's exclusive lock ----
    await withTenant(
      schoolId,
      async (db) => {
        await db.$executeRawUnsafe(`SET LOCAL lock_timeout = '${this.lockWaitMs}ms'`);
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic-config:" + schoolId}, 0))`;
        // One conditional statement decides it, in the database: the operation must still be READY,
        // the lease must still be ours and unexpired, and no cancel may have been requested. A cancel
        // that lands first makes this update match nothing; one that lands after finds COMMITTING.
        const now = new Date();
        const flipped = await db.academicChangeOperation.updateMany({
          where: { id: operationId, status: "READY", leaseOwner: this.workerId, leaseExpiresAt: { gt: now }, cancelRequestedAt: null },
          data: { status: "COMMITTING", progress: { phase: "COMMITTING", done: 0, total: 1 } },
        });
        if (flipped.count !== 1) {
          const seen = await db.academicChangeOperation.findUnique({ where: { id: operationId }, select: { status: true, cancelRequestedAt: true } });
          throw seen?.status === "CANCELLED" || seen?.cancelRequestedAt ? new Cancelled() : new LeaseLost();
        }
        const fresh = await db.academicChangeOperation.findUniqueOrThrow({ where: { id: operationId } });
        // Permission is judged at commit time too: whoever confirmed must
        // still be active and still hold a role allowed for this kind
        // (grading kinds: owner/admin/Principal/Head/Exam; else owner/admin).
        const confirmer = fresh.confirmedBy ?? fresh.actorId;
        const person = await db.user.findUnique({ where: { id: confirmer }, select: { isActive: true } });
        const grants = await db.userRole.findMany({ where: { userId: confirmer }, select: { role: { select: { key: true } } } });
        const keys = grants.map((g) => g.role.key);
        if (!person?.isActive || !canRunAcademicChangeKind(keys, fresh.kind)) {
          throw new ForbiddenError("The person who confirmed this change no longer has permission to make it, so nothing was changed. Start it again from an account that still holds that duty.");
        }
        const { result, snapshotId } = await this.changes.commitOperation(
          db,
          { schoolId, userId: fresh.confirmedBy ?? fresh.actorId },
          fresh.actorRole,
          fresh,
          fresh.confirmationMethod ?? "NONE",
          fresh.reason,
          { ipAddress: null, userAgent: "background-execution" },
        );
        await db.academicChangeStagedRow.deleteMany({ where: { operationId } });
        await db.academicChangeOperation.update({
          where: { id: operationId },
          data: { status: "COMPLETED", result: result as Prisma.InputJsonValue, snapshotId, completedAt: new Date(), progress: { phase: "DONE", done: 1, total: 1 }, failure: Prisma.DbNull, errorCode: null },
        });
      },
      { timeoutMs: COMMIT_TIMEOUT_MS },
    );
  }

  // A fatal error ends the operation with a durable, value-free failure record; anything else is
  // retried with backoff until the attempts run out, then ends the same way.
  private async recordFailure(schoolId: string, operationId: string, err: unknown): Promise<void> {
    const fatal = isFatal(err);
    const code = err instanceof BaseError ? String((err as { code?: string }).code ?? "EXECUTION_FAILED") : "EXECUTION_FAILED";
    this.logger.error(`academic change ${operationId} attempt failed (${code}${fatal ? ", fatal" : ""})`);
    await withTenant(schoolId, async (db) => {
      const op = await db.academicChangeOperation.findUnique({ where: { id: operationId } });
      if (!op || ["COMPLETED", "CANCELLED", "FAILED"].includes(op.status)) return;
      const attempt = op.attempts + 1;
      const exhausted = fatal || attempt >= op.maxAttempts;
      if (!exhausted) {
        await db.academicChangeOperation.update({
          where: { id: operationId },
          // Back to what it was (the commit transaction rolled back, so a COMMITTING mark never persisted).
          data: { attempts: attempt, nextAttemptAt: backoff(attempt), failure: { code, retryable: true, attempt, at: new Date().toISOString() } as Prisma.InputJsonValue, errorCode: code },
        });
        return;
      }
      await db.academicChangeOperation.update({
        where: { id: operationId },
        data: { status: "FAILED", attempts: attempt, errorCode: code, completedAt: new Date(), leaseOwner: null, leaseExpiresAt: null, nextAttemptAt: null, failure: { code, retryable: false, attempt, at: new Date().toISOString() } as Prisma.InputJsonValue, progress: { phase: "FAILED", done: 0, total: 1 } },
      });
      await db.academicChangeStagedRow.deleteMany({ where: { operationId } });
      await db.auditLog.create({
        data: { schoolId, userId: op.confirmedBy ?? op.actorId, action: "academic-change.failed", entityType: "academic_change", entityId: operationId, metadata: { operationId, kind: op.kind, code, attempts: attempt, outcome: "FAILED_NOTHING_CHANGED" } as Prisma.InputJsonValue },
      });
    });
  }
}
