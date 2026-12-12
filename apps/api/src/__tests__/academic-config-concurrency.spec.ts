import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";

import { lockAcademicConfigExclusive, lockAcademicConfigShared, tryLockAcademicConfigExclusive } from "../modules/grading/grading-resolution";

// Everything that writes scores, summaries, result state or exam-paper links must
// take part in the school's academic-configuration lock (shared for ordinary work,
// exclusive for a configuration change), so a result can never be written, approved
// or published halfway through a grading change. docs/modules/academic-flexibility.md §8.

const SRC = join(__dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts") && !/\.(spec|test)\.ts$/.test(p)) out.push(p);
  }
  return out;
}

const WRITES = /\b(assessmentScore|assessment|reportCard|examPaper)\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/;

// A file that writes these tables must either take the lock itself or be listed
// here with the reason it does not need to. A NEW writer fails this test until
// someone decides which it is.
const EXEMPT: Record<string, string> = {
  "modules/report-cards/render/render.service.ts": "writes pdfStatus/artifact only; never a score, total or status",
  "modules/report-cards/render/render.processor.ts": "writes pdfStatus/artifact only",
  "modules/report-cards/workflow/subject-reviewed-cascade.ts": "always called inside a transaction that already holds the shared lock (signOff, build)",
  "modules/report-comments/report-comments.service.ts": "edits a comment on a summary; the comment does not depend on the grading scheme",
  "modules/enrollments/enrollments.service.ts": "moves a summary's class arm; does not touch a score, total or scheme",
  "modules/academic-changes/grading-change.apply.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/boundary-change.handler.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/result-reopen.handler.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/academic-structure.handlers.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/cell-scope.ts": "helpers called only from change handlers and restores, under the executor's exclusive lock",
  "modules/academic-changes/grading-override.handler.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/override-restore.ts": "a snapshot restore, under the exclusive lock taken by the executor",
  "modules/academic-changes/boundary-restore.ts": "runs under the exclusive lock taken by the executor",
  "modules/academic-changes/snapshot-restore.ts": "runs under the exclusive lock taken by the executor",
  "modules/exam-papers/exam-papers.service.ts": "links go through assertComponentsInTermScheme, which takes the shared lock",
};

describe("academic configuration lock coverage", () => {
  const files = walk(SRC).filter((f) => WRITES.test(readFileSync(f, "utf8")));

  it("every writer of scores, summaries, report cards or exam papers takes the lock or is justified", () => {
    const unaccounted: string[] = [];
    for (const f of files) {
      const rel = relative(SRC, f);
      const text = readFileSync(f, "utf8");
      const locks = /lockAcademicConfig(Shared|Exclusive)/.test(text) || /tryLockAcademicConfigExclusive/.test(text);
      if (!locks && !EXEMPT[rel]) unaccounted.push(rel);
    }
    expect(unaccounted).toEqual([]);
  });

  it("every exemption still names a file that writes (no stale excuses)", () => {
    const rels = new Set(files.map((f) => relative(SRC, f)));
    expect(Object.keys(EXEMPT).filter((k) => !rels.has(k))).toEqual([]);
  });

  it("the result workflow and report-card build take the lock before they change anything", () => {
    for (const rel of ["modules/report-cards/workflow/report-card-workflow.service.ts", "modules/report-cards/report-card.service.ts", "modules/assessment/aggregation.service.ts"]) {
      expect(readFileSync(join(SRC, rel), "utf8"), rel).toMatch(/lockAcademicConfigShared\(db, authCtx\.schoolId\)/);
    }
  });
});

describe("academic configuration lock behaviour (real database)", () => {
  const schoolId = "00000000-0000-4000-8000-0000000c0c01";
  afterAll(() => basePrisma.$disconnect());

  it("a result write waits for a configuration change in progress, and a change waits for a result write", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const change = withTenant(schoolId, async (db) => {
      await lockAcademicConfigExclusive(db, schoolId);
      events.push("change:locked");
      await gate;
      events.push("change:commit");
    });
    await new Promise((r) => setTimeout(r, 150));
    const write = withTenant(schoolId, async (db) => {
      await lockAcademicConfigShared(db, schoolId);
      events.push("write:locked");
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toEqual(["change:locked"]); // the write is waiting
    release();
    await Promise.all([change, write]);
    expect(events).toEqual(["change:locked", "change:commit", "write:locked"]);

    // And the other way round: a change cannot start while a result write is open.
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    const write2 = withTenant(schoolId, async (db) => {
      await lockAcademicConfigShared(db, schoolId);
      await gate2;
    });
    await new Promise((r) => setTimeout(r, 150));
    const attempt = await withTenant(schoolId, (db) => tryLockAcademicConfigExclusive(db, schoolId));
    expect(attempt).toBe(false);
    release2();
    await write2;
    expect(await withTenant(schoolId, (db) => tryLockAcademicConfigExclusive(db, schoolId))).toBe(true);
  });
});
