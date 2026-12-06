import { Injectable } from "@nestjs/common";

import { basePrisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  normaliseCbtCode,
  type CbtPackDownloadDto,
  type CbtPackEnvelope,
  type CbtSyncBatch,
  type CbtSyncResultDto,
} from "@school-kit/types";
import { resolveSchoolCode } from "../../common/slug/school-code.js";
import { deriveSyncKeyBuffer, ingestAttempts, loadAnswerSheet, verifySignature, type AnswerSheet } from "./cbt-attempt-ingest.js";

// ---------------------------------------------------------------------------
// Online exams (CBT2) — the two public endpoints a lab machine calls
// (docs/modules/cbt.md D3, D5, D6, D9). No staff session and no guard, on
// purpose: lab students have no accounts (D5). What stands in for one:
//
//   * DOWNLOAD needs the school's slug and the 6-character access code, and
//     returns only the encrypted envelope. Knowing both still reveals nothing
//     until the unlock code is typed (D3).
//   * SYNC needs every batch signed with HMAC-SHA256 under a key derived from
//     the UNLOCK code (cbt-web-crypto.ts `deriveSyncKey`). Only a machine the
//     invigilator unlocked holds it. A signed batch replayed later changes
//     nothing, because the server keeps the highest `seq` per (student,
//     machine) and a replay is never higher than what it already has.
//
// Pre-tenant: the school comes from its slug (`schools` has no RLS policy, as
// in the Result Checker); everything after runs under that school's GUC.
// No SECURITY DEFINER function.
//
// Kept in its own module so it can run alone as the exam-day service
// (`API_MODE=cbt-delivery`, CBT4), apart from fees and report cards.
// ---------------------------------------------------------------------------

const NO_PACK = "No exam matches that code at this school. Check the access code on the invigilator sheet.";

/** Derived keys and frozen papers are cached; this bounds each cache. */
const CACHE_LIMIT = 500;

type Db = Parameters<Parameters<typeof withTenant>[1]>[0];

function remember<V>(cache: Map<string, V>, key: string, value: V): V {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  cache.set(key, value);
  return value;
}

@Injectable()
export class CbtDeliveryService {
  // PBKDF2 at 210,000 rounds costs tens of milliseconds; a lab syncs every
  // 30 seconds per machine, so the key is derived once per sitting.
  // The in-flight derivation is what is cached (a Promise), not just the result:
  // when a lab unlocks, hundreds of first syncs arrive in the same second, and
  // each used to derive the key itself while holding one of the pool's three
  // database connections (measured 2026-12-06: 500 cold first syncs p95 1.4 s
  // against 14 ms warm). Now the first derives and the rest wait for it.
  private readonly syncKeys = new Map<string, Promise<Buffer>>();
  // The encrypted envelope of each published pack, by sitting and build time.
  // It is immutable once built (republishing changes `packBuiltAt`, so the key
  // changes), and re-reading and re-parsing ~200 KB of JSONB for every machine
  // in a lab is what made 500 simultaneous downloads p95 1.8 s.
  private readonly packs = new Map<string, CbtPackEnvelope>();
  // A sitting is always on a FINAL paper, and FINAL papers are frozen, so the
  // options a student may pick never change for a given paper.
  private readonly sheets = new Map<string, AnswerSheet>();

  /** GET /cbt-delivery/:slug/packs/:accessCode */
  async downloadPack(slug: string, rawAccessCode: string): Promise<CbtPackDownloadDto> {
    const school = await this.resolveSchool(slug);
    const accessCode = normaliseCbtCode(rawAccessCode);
    if (!/^[A-Z2-9]{6}$/.test(accessCode)) throw new NotFoundError(NO_PACK);
    return withTenant(school.id, async (db) => {
      // Status and build time first (a few bytes); the pack itself only on a
      // cache miss. Status is read on every request, so unpublishing or
      // closing takes effect at once.
      const sitting = await db.cbtSitting.findUnique({
        where: { schoolId_accessCode: { schoolId: school.id, accessCode } },
        select: { id: true, status: true, packBuiltAt: true },
      });
      if (!sitting || sitting.status === "DRAFT" || !sitting.packBuiltAt) throw new NotFoundError(NO_PACK);
      if (sitting.status === "CLOSED") {
        throw new ConflictError("SITTING_CLOSED", "This exam has been closed by the school.");
      }
      const cacheKey = `${sitting.id}:${sitting.packBuiltAt.getTime()}`;
      const hit = this.packs.get(cacheKey);
      if (hit) return { envelope: hit };
      const row = await db.cbtSitting.findUnique({ where: { id: sitting.id }, select: { pack: true } });
      if (!row?.pack) throw new NotFoundError(NO_PACK);
      return { envelope: remember(this.packs, cacheKey, row.pack as unknown as CbtPackEnvelope) };
    });
  }

  /** POST /cbt-delivery/:slug/sittings/:sittingId/answers */
  async sync(
    slug: string,
    sittingId: string,
    batch: CbtSyncBatch,
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<CbtSyncResultDto> {
    const school = await this.resolveSchool(slug);
    return withTenant(school.id, async (db) => {
      const sitting = await db.cbtSitting.findUnique({
        where: { id: sittingId },
        select: { id: true, status: true, unlockCode: true, paperId: true },
      });
      if (!sitting) throw new NotFoundError("That exam could not be found at this school.");

      // Signature first: nothing below is any of an unsigned caller's business.
      const key = await this.syncKey(sitting.id, sitting.unlockCode);
      if (!rawBody || !signature || !verifySignature(key, rawBody, signature)) {
        throw new UnauthorizedError(
          "CBT_BAD_SIGNATURE",
          "These answers were not sent by a computer unlocked for this exam. Ask the invigilator to type the unlock code again.",
        );
      }
      // A published sitting can go back to draft only while no answers exist
      // (D2), so a draft here is a machine holding an old pack.
      if (sitting.status === "DRAFT") {
        throw new ConflictError("SITTING_NOT_PUBLISHED", "The school took this exam back. Download it again.");
      }
      // CLOSED still accepts: a machine that was offline at the close keeps
      // its answers, and the late arrival is plain from `last_received_at`
      // against the close time (D6 — flag, don't reject; CBT3 shows it).

      // Only this batch's students, not the whole register (500 rows per
      // request in a big lab, for a batch that names one or two).
      const candidates = new Map(
        (
          await db.cbtCandidate.findMany({
            where: { sittingId, studentId: { in: batch.attempts.map((a) => a.studentId) } },
            select: { id: true, studentId: true },
          })
        ).map((c) => [c.studentId, c.id]),
      );
      const sheet = await this.answerSheet(db, sitting.paperId);

      const results = await ingestAttempts(db, school.id, sittingId, batch.deviceId, batch.attempts, candidates, sheet);
      return { results };
    });
  }

  // -------------------------------------------------------------------------

  private syncKey(sittingId: string, unlockCode: string): Promise<Buffer> {
    const cacheKey = `${sittingId}:${unlockCode}`;
    const hit = this.syncKeys.get(cacheKey);
    if (hit) return hit;
    const pending = deriveSyncKeyBuffer(unlockCode, sittingId);
    // A failed derivation must not stay cached.
    pending.catch(() => this.syncKeys.delete(cacheKey));
    return remember(this.syncKeys, cacheKey, pending);
  }

  private async answerSheet(db: Db, paperId: string): Promise<AnswerSheet> {
    const hit = this.sheets.get(paperId);
    if (hit) return hit;
    return remember(this.sheets, paperId, await loadAnswerSheet(db, paperId));
  }

  private async resolveSchool(slug: string): Promise<{ id: string }> {
    // `schools` is the tenant table and carries no RLS policy.
    // An earlier code resolves too: packs downloaded before a change still sync.
    const found = await resolveSchoolCode(slug);
    const school = found
      ? await basePrisma.school.findUnique({ where: { id: found.schoolId }, select: { id: true, suspendedAt: true } })
      : null;
    if (!school) throw new NotFoundError(NO_PACK);
    // Suspension blocks every sign-in (platform-admin D6); sitting an exam is one.
    if (school.suspendedAt) {
      throw new ForbiddenError("SCHOOL_SUSPENDED", "This school's account is suspended. Please contact the school.");
    }
    return school;
  }
}
