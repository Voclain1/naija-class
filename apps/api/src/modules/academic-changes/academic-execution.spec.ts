import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import type { GradingChangeProposal } from "@school-kit/types";

import { lockAcademicConfigShared } from "../grading/grading-resolution";
import { gradeBoundaryHandler } from "./boundary-change.handler";
import { AcademicExecutionService } from "./academic-execution.service";
import { makeHarness, type Ctx, reqCtx } from "./academic-changes.support.test";
import type { StageResult } from "./change-handler";

const BANDS = [
  { letter: "P", minScore: 50, maxScore: 100 },
  { letter: "F", minScore: 0, maxScore: 49 },
];

describe("durable execution of academic changes", () => {
  const h = makeHarness();
  afterAll(h.cleanup);

  const worker = (id: string, extra: { lockWaitMs?: number } = {}) => new AcademicExecutionService(h.service).configure({ autorun: false, workerId: id, ...extra });
  const bProposal = (setId: string, bands = BANDS) =>
    ({ kind: "GRADE_BOUNDARY_CHANGE", baseBoundarySetId: setId, boundaries: bands, target: { type: "SCHOOL_DEFAULT" }, existingResults: { strategy: "PRESERVE", applyToTermIds: [] } }) as unknown as GradingChangeProposal;
  const setOf = (schoolId: string) => withTenant(schoolId, async (db) => (await db.gradingScheme.findFirstOrThrow({ select: { currentBoundarySetId: true } })).currentBoundarySetId);

  async function queue(ctx: Ctx, p: GradingChangeProposal) {
    const preview = await h.service.preview(ctx, p);
    const c = preview.confirmation;
    const queued = await h.service.execute(
      ctx, preview.operationId,
      {
        confirmationToken: preview.confirmationToken, idempotencyKey: `idem-${Math.random().toString(36).slice(2)}`, mode: "ASYNC",
        acknowledgedConsequences: c.acknowledgementRequired ? true : undefined, typedPhrase: c.typedPhrase ?? undefined,
        reason: c.reasonRequired ? "test" : undefined, currentPassword: c.reauthenticationRequired ? "Correct-Horse-9" : undefined,
      } as never,
      reqCtx,
    );
    return { preview, queued };
  }
  const status = (schoolId: string, id: string) => withTenant(schoolId, (db) => db.academicChangeOperation.findUniqueOrThrow({ where: { id } }));
  const staged = (schoolId: string, id: string) => withTenant(schoolId, (db) => db.academicChangeStagedRow.count({ where: { operationId: id } }));

  // A handler whose stage writes one staged row per chunk. `hook` can interrupt it.
  function stagedHandler(opts: { chunks: number; hook?: (chunk: number) => void | Promise<void> }) {
    const calls: number[] = [];
    const handler = {
      ...gradeBoundaryHandler,
      async stage(db: never, ctx: { schoolId: string; operationId: string }, _p: unknown, cursor: unknown): Promise<StageResult> {
        const n = (cursor as { n: number } | null)?.n ?? 0;
        calls.push(n);
        await opts.hook?.(n);
        await (db as { academicChangeStagedRow: { upsert: (a: unknown) => Promise<unknown> } }).academicChangeStagedRow.upsert({
          where: { operationId_bucket_key: { operationId: ctx.operationId, bucket: "demo", key: String(n) } },
          create: { schoolId: ctx.schoolId, operationId: ctx.operationId, bucket: "demo", key: String(n), payload: { n } },
          update: { payload: { n } },
        });
        const next = n + 1;
        return { cursor: next >= opts.chunks ? null : { n: next }, done: next >= opts.chunks, progress: { done: next, total: opts.chunks } };
      },
    };
    return { handler, calls };
  }
  const install = (handler: unknown) => ((h.service as unknown as { handlers: Record<string, unknown> }).handlers.GRADE_BOUNDARY_CHANGE = handler);

  it("a queued change completes in the background with the same outcome and audit as a synchronous one", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    const base = await setOf(schoolId);
    const { queued } = await queue(ctx, bProposal(base));
    expect(queued.status).toBe("QUEUED");
    expect(queued.executionMode).toBe("ASYNC");
    expect(await setOf(schoolId)).toBe(base); // nothing live changed yet
    const done = await worker("w1").run(schoolId, queued.id);
    expect(done.status).toBe("COMPLETED");
    expect(await setOf(schoolId)).not.toBe(base);
    const audit = await withTenant(schoolId, (db) => db.auditLog.count({ where: { action: "academic-change.grade-boundaries.execute", entityId: queued.id } }));
    expect(audit).toBe(1);
    // Running it again changes nothing.
    const again = await worker("w2").run(schoolId, queued.id);
    expect(again.status).toBe("COMPLETED");
    expect(await withTenant(schoolId, (db) => db.gradeBoundarySet.count())).toBe(2);
  });

  it("staging is invisible, observable, and the commit is the only moment live data changes", async () => {
    const { handler, calls } = stagedHandler({ chunks: 4 });
    install(handler);
    const { schoolId, ctx } = await h.makeSchool();
    const base = await setOf(schoolId);
    const { queued } = await queue(ctx, bProposal(base));
    const seen: Array<{ staged: number; live: boolean }> = [];
    const w = worker("w1");
    const orig = handler.stage.bind(handler);
    handler.stage = async (db, c, p, cur) => {
      seen.push({ staged: await staged(schoolId, queued.id), live: (await setOf(schoolId)) === base });
      return orig(db, c, p, cur);
    };
    const done = await w.run(schoolId, queued.id);
    expect(done.status).toBe("COMPLETED");
    expect(calls).toEqual([0, 1, 2, 3]);
    expect(seen.map((s) => s.staged)).toEqual([0, 1, 2, 3]); // grew chunk by chunk
    expect(seen.every((s) => s.live)).toBe(true); // live data never changed while staging
    expect(await staged(schoolId, queued.id)).toBe(0); // staged rows are cleared by the commit
    expect((await status(schoolId, queued.id)).progress).toMatchObject({ phase: "DONE" });
  });

  it("a crash mid-staging resumes from the stored cursor on another worker, without duplicating work", async () => {
    let boom = true;
    const { handler, calls } = stagedHandler({ chunks: 5, hook: (n) => { if (n === 3 && boom) { boom = false; throw new Error("simulated crash"); } } });
    install(handler);
    const { schoolId, ctx } = await h.makeSchool();
    const { queued } = await queue(ctx, bProposal(await setOf(schoolId)));
    const first = await worker("w1").run(schoolId, queued.id);
    expect(first.status).toBe("STAGING");
    expect(first.attempts).toBe(1);
    expect(first.failure).toMatchObject({ code: "EXECUTION_FAILED", retryable: true });
    expect(first.nextAttemptAt).not.toBeNull();
    expect(await staged(schoolId, queued.id)).toBe(3);
    // Not yet due: the second worker leaves it alone.
    expect((await worker("w2").run(schoolId, queued.id)).status).toBe("STAGING");
    await withTenant(schoolId, (db) => db.academicChangeOperation.update({ where: { id: queued.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } }));
    const second = await worker("w2").run(schoolId, queued.id);
    expect(second.status).toBe("COMPLETED");
    expect(calls).toEqual([0, 1, 2, 3, 3, 4]); // chunk 3 retried, 0-2 never redone
  });

  it("retries are bounded: after the last attempt the operation FAILED with a durable record and nothing changed", async () => {
    const { handler } = stagedHandler({ chunks: 3, hook: () => { throw new Error("always"); } });
    install(handler);
    const { schoolId, ctx } = await h.makeSchool();
    const base = await setOf(schoolId);
    const { queued } = await queue(ctx, bProposal(base));
    let last = queued;
    for (let i = 0; i < 5; i += 1) {
      await withTenant(schoolId, (db) => db.academicChangeOperation.updateMany({ where: { id: queued.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } }));
      last = await worker(`w${i}`).run(schoolId, queued.id);
      if (last.status === "FAILED") break;
    }
    expect(last.status).toBe("FAILED");
    expect(last.attempts).toBe(3);
    expect(last.failure).toMatchObject({ retryable: false });
    expect(await setOf(schoolId)).toBe(base);
    expect(await staged(schoolId, queued.id)).toBe(0);
    expect(await withTenant(schoolId, (db) => db.auditLog.count({ where: { action: "academic-change.failed", entityId: queued.id } }))).toBe(1);
    // A failed operation is never retried by a later worker.
    expect((await worker("late").run(schoolId, queued.id)).status).toBe("FAILED");
  });

  it("a preview that went stale while queued fails at once (no retry) and changes nothing", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    const t = await h.addTerm(schoolId, { seq: 1 });
    const base = await setOf(schoolId);
    const { queued } = await queue(ctx, bProposal(base));
    await h.addScores(schoolId, ctx.userId, t.termId); // the school moved on after previewing
    const out = await worker("w1").run(schoolId, queued.id);
    expect(out.status).toBe("FAILED");
    expect(out.errorCode).toBe("PREVIEW_STALE");
    expect(out.attempts).toBe(1);
    expect(await setOf(schoolId)).toBe(base);
  });

  it("cancelling before the commit stops the work and clears staged rows; after completion it is refused", async () => {
    install(gradeBoundaryHandler);
    const a = await h.makeSchool();
    const base = await setOf(a.schoolId);
    const { queued } = await queue(a.ctx, bProposal(base));
    const exec = worker("w1");
    const cancelled = await exec.cancel(a.ctx, queued.id);
    expect(cancelled.status).toBe("CANCELLED");
    expect((await worker("w2").run(a.schoolId, queued.id)).status).toBe("CANCELLED");
    expect(await setOf(a.schoolId)).toBe(base);

    const b = await h.makeSchool();
    const q2 = await queue(b.ctx, bProposal(await setOf(b.schoolId)));
    await worker("w3").run(b.schoolId, q2.queued.id);
    await expect(exec.cancel(b.ctx, q2.queued.id)).rejects.toMatchObject({ code: "OPERATION_NOT_CANCELLABLE" });
  });

  it("cancelling mid-staging stops at the next chunk boundary and discards what was staged", async () => {
    let cancelAt = 0;
    let cancelling: Promise<unknown> = Promise.resolve();
    let opId = "";
    const { schoolId, ctx } = await h.makeSchool();
    const exec = worker("w1");
    // The cancel arrives while chunk 2 is open: it waits for that chunk's transaction, then wins.
    const { handler } = stagedHandler({ chunks: 6, hook: (n) => { if (n === 2) { cancelAt = n; cancelling = exec.cancel(ctx, opId); } } });
    install(handler);
    const { queued } = await queue(ctx, bProposal(await setOf(schoolId)));
    opId = queued.id;
    const out = await exec.run(schoolId, queued.id);
    await cancelling;
    expect(cancelAt).toBe(2);
    expect(["CANCELLED", "STAGING"]).toContain(out.status); // run() reads before the cancel lands, or after
    expect((await status(schoolId, queued.id)).status).toBe("CANCELLED");
    expect(await staged(schoolId, queued.id)).toBe(0);
  });

  it("two workers racing for one operation apply it exactly once", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    const { queued } = await queue(ctx, bProposal(await setOf(schoolId)));
    const results = await Promise.all([worker("wa").run(schoolId, queued.id), worker("wb").run(schoolId, queued.id), worker("wc").run(schoolId, queued.id)]);
    expect(results.every((r) => ["COMPLETED", "READY", "QUEUED", "STAGING"].includes(r.status))).toBe(true);
    expect((await status(schoolId, queued.id)).status).toBe("COMPLETED");
    expect(await withTenant(schoolId, (db) => db.gradeBoundarySet.count())).toBe(2); // one new set, not two
  });

  it("only one change may be queued or running per school", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    await queue(ctx, bProposal(await setOf(schoolId)));
    const second = await h.service.preview(ctx, bProposal(await setOf(schoolId), [{ letter: "A", minScore: 0, maxScore: 100 }]));
    await expect(
      h.service.execute(ctx, second.operationId, { confirmationToken: second.confirmationToken, idempotencyKey: "second-key-1", mode: "ASYNC", acknowledgedConsequences: true } as never, reqCtx),
    ).rejects.toMatchObject({ code: "CHANGE_IN_PROGRESS" });
  });

  it("a result writer holding the school's lock makes the commit back off and retry, then succeed", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    const { queued } = await queue(ctx, bProposal(await setOf(schoolId)));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const writer = withTenant(schoolId, async (db) => { await lockAcademicConfigShared(db, schoolId); locked(); await gate; });
    await held;
    const out = await worker("w1", { lockWaitMs: 250 }).run(schoolId, queued.id);
    expect(out.status).toBe("READY");
    expect(out.attempts).toBe(1);
    expect(out.failure).toMatchObject({ retryable: true });
    release();
    await writer;
    await withTenant(schoolId, (db) => db.academicChangeOperation.update({ where: { id: queued.id }, data: { nextAttemptAt: null } }));
    expect((await worker("w2").run(schoolId, queued.id)).status).toBe("COMPLETED");
  });

  it("the recovery sweep finishes work whose worker disappeared, and clears the school's flag when idle", async () => {
    install(gradeBoundaryHandler);
    const { schoolId, ctx } = await h.makeSchool();
    const { queued } = await queue(ctx, bProposal(await setOf(schoolId)));
    // A worker took the lease and died: the lease simply expires.
    await withTenant(schoolId, (db) => db.academicChangeOperation.update({ where: { id: queued.id }, data: { leaseOwner: "dead-worker", leaseExpiresAt: new Date(Date.now() - 1000) } }));
    expect((await basePrisma.school.findUniqueOrThrow({ where: { id: schoolId }, select: { academicWorkPending: true } })).academicWorkPending).toBe(true);
    await worker("sweeper").sweep();
    expect((await status(schoolId, queued.id)).status).toBe("COMPLETED");
    expect((await basePrisma.school.findUniqueOrThrow({ where: { id: schoolId }, select: { academicWorkPending: true } })).academicWorkPending).toBe(false);
  });

  it("an operation of one school is invisible to another school's tenant, owner and cancel", async () => {
    install(gradeBoundaryHandler);
    const a = await h.makeSchool();
    const b = await h.makeSchool();
    const { queued } = await queue(a.ctx, bProposal(await setOf(a.schoolId)));
    await expect(worker("w").cancel(b.ctx, queued.id)).rejects.toThrow("could not be found");
    const seen = await withTenant(b.schoolId, (db) => db.academicChangeOperation.count({ where: { id: queued.id } }));
    expect(seen).toBe(0);
  });
});
