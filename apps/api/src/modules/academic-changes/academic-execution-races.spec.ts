import { afterAll, describe, expect, it } from "vitest";

import { withTenant } from "@school-kit/db";
import type { GradingChangeProposal } from "@school-kit/types";

import { gradeBoundaryHandler } from "./boundary-change.handler";
import { AcademicExecutionService } from "./academic-execution.service";
import { makeHarness, type Ctx, reqCtx } from "./academic-changes.support.test";

const BANDS = [
  { letter: "P", minScore: 50, maxScore: 100 },
  { letter: "F", minScore: 0, maxScore: 49 },
];

// The READY -> COMMITTING step is one conditional statement. These specs press
// on it from every side: a cancel, an expired lease, a takeover, and a
// confirmer who loses permission after confirming.
describe("the commit step is atomic and conditional", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  const worker = (id: string) => new AcademicExecutionService(h.service).configure({ autorun: false, workerId: id });
  const proposal = (setId: string) =>
    ({ kind: "GRADE_BOUNDARY_CHANGE", baseBoundarySetId: setId, boundaries: BANDS, target: { type: "SCHOOL_DEFAULT" }, existingResults: { strategy: "PRESERVE", applyToTermIds: [] } }) as unknown as GradingChangeProposal;
  const setOf = (schoolId: string) => withTenant(schoolId, async (db) => (await db.gradingScheme.findFirstOrThrow({ select: { currentBoundarySetId: true } })).currentBoundarySetId);
  const sets = (schoolId: string) => withTenant(schoolId, (db) => db.gradeBoundarySet.count());
  const row = (schoolId: string, id: string) => withTenant(schoolId, (db) => db.academicChangeOperation.findUniqueOrThrow({ where: { id } }));
  const drive = (w: AcademicExecutionService, schoolId: string, id: string) => (w as unknown as { drive: (s: string, i: string) => Promise<void> }).drive(schoolId, id);

  async function queued(ctx: Ctx) {
    const base = await setOf(ctx.schoolId);
    const preview = await h.service.preview(ctx, proposal(base));
    const c = preview.confirmation;
    const op = await h.service.execute(ctx, preview.operationId, {
      confirmationToken: preview.confirmationToken, idempotencyKey: `i-${Math.random().toString(36).slice(2)}`, mode: "ASYNC",
      acknowledgedConsequences: c.acknowledgementRequired ? true : undefined, typedPhrase: c.typedPhrase ?? undefined,
      reason: c.reasonRequired ? "test" : undefined, currentPassword: c.reauthenticationRequired ? "Correct-Horse-9" : undefined,
    } as never, reqCtx);
    return { id: op.id, base };
  }
  const makeReady = (schoolId: string, id: string, lease: { owner: string; ms: number }, extra: Record<string, unknown> = {}) =>
    withTenant(schoolId, (db) =>
      db.academicChangeOperation.update({ where: { id }, data: { status: "READY", leaseOwner: lease.owner, leaseExpiresAt: new Date(Date.now() + lease.ms), ...extra } }),
    );

  it("a cancel that lands during the commit loses; the change is applied exactly once", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const { id, base } = await queued(ctx);
    let cancelAttempt: Promise<unknown> | null = null;
    const w = worker("w1");
    (h.service as unknown as { handlers: Record<string, unknown> }).handlers.GRADE_BOUNDARY_CHANGE = {
      ...gradeBoundaryHandler,
      async apply(...args: Parameters<typeof gradeBoundaryHandler.apply>) {
        cancelAttempt = w.cancel(ctx as never, id).then(() => "cancelled", (e: { code?: string }) => e.code ?? "error");
        await new Promise((r) => setTimeout(r, 150)); // the cancel is now waiting on the row the commit holds
        return gradeBoundaryHandler.apply(...args);
      },
    };
    const done = await w.run(schoolId, id);
    expect(done.status).toBe("COMPLETED");
    expect(await cancelAttempt).toBe("OPERATION_NOT_CANCELLABLE");
    expect(await sets(schoolId)).toBe(2);
    expect(await setOf(schoolId)).not.toBe(base);
    (h.service as unknown as { handlers: Record<string, unknown> }).handlers.GRADE_BOUNDARY_CHANGE = gradeBoundaryHandler;
  });

  it("a cancel that lands before the commit wins: nothing is applied", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const { id, base } = await queued(ctx);
    await makeReady(schoolId, id, { owner: "w1", ms: 60_000 }, { cancelRequestedAt: new Date() });
    await expect(drive(worker("w1"), schoolId, id)).rejects.toThrow();
    expect((await row(schoolId, id)).status).not.toBe("COMPLETED");
    expect(await setOf(schoolId)).toBe(base);
    expect(await sets(schoolId)).toBe(1);
  });

  it("an expired lease cannot commit", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const { id, base } = await queued(ctx);
    await makeReady(schoolId, id, { owner: "w1", ms: -5_000 });
    await expect(drive(worker("w1"), schoolId, id)).rejects.toThrow();
    expect((await row(schoolId, id)).status).toBe("READY");
    expect(await setOf(schoolId)).toBe(base);
  });

  it("a worker that took over after expiry commits once, and the old worker cannot commit afterwards", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const { id } = await queued(ctx);
    await makeReady(schoolId, id, { owner: "w1", ms: -5_000 });
    const second = await worker("w2").run(schoolId, id);
    expect(second.status).toBe("COMPLETED");
    await expect(drive(worker("w1"), schoolId, id)).rejects.toThrow(); // stale worker: the row is no longer READY and ours
    expect(await sets(schoolId)).toBe(2);
    expect(await withTenant(schoolId, (db) => db.auditLog.count({ where: { action: "academic-change.grade-boundaries.execute", entityId: id } }))).toBe(1);
  });

  it("a confirmer who loses permission after confirming cannot have the change applied", async () => {
    const { schoolId, ctx } = await h.makeSchool();
    const { id, base } = await queued(ctx);
    await withTenant(schoolId, (db) => db.user.update({ where: { id: ctx.userId }, data: { isActive: false } }));
    const done = await worker("w1").run(schoolId, id);
    expect(done.status).toBe("FAILED");
    expect(await setOf(schoolId)).toBe(base);
    expect(await sets(schoolId)).toBe(1);
    expect(await withTenant(schoolId, (db) => db.auditLog.count({ where: { action: "academic-change.failed", entityId: id } }))).toBe(1);
  });
});
