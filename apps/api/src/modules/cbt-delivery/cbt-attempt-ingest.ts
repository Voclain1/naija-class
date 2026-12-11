import * as crypto from "node:crypto";
import { promisify } from "node:util";

import type { withTenant } from "@school-kit/db";
import {
  CBT_PACK_KDF,
  cbtSyncSalt,
  normaliseCbtCode,
  type CbtAttemptSnapshot,
  type CbtSyncResultDto,
} from "@school-kit/types";

// The one place answer snapshots become stored attempts, used by the lab
// machine's signed sync (cbt-delivery.service.ts) and by a staff member's
// reviewed recovery of an exported file (cbt-sittings.service.ts). Same
// register check, same paper check, same single-statement "highest seq wins":
// recovery can never store anything a normal sync would have refused, and
// storing the same snapshot twice, from either path, changes nothing.
// Imports nothing from the rest of the API (the exam-day service runs alone).

const pbkdf2 = promisify(crypto.pbkdf2);

type Db = Parameters<Parameters<typeof withTenant>[1]>[0];

/** itemId → the option ids a student may choose for it. */
export type AnswerSheet = Map<string, Set<string>>;

export function deriveSyncKeyBuffer(unlockCode: string, sittingId: string): Promise<Buffer> {
  return pbkdf2(normaliseCbtCode(unlockCode), cbtSyncSalt(sittingId), CBT_PACK_KDF.iterations, CBT_PACK_KDF.keyLengthBits / 8, "sha256");
}

export function verifySignature(key: Buffer, body: Buffer, signature: string): boolean {
  const expected = crypto.createHmac("sha256", key).update(body).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/** Every answer is an option of a multiple-choice item on this paper. */
export function answersFit(sheet: AnswerSheet, answers: Record<string, string>): boolean {
  return Object.entries(answers).every(([itemId, optionId]) => sheet.get(itemId)?.has(optionId) ?? false);
}

export async function loadAnswerSheet(db: Db, paperId: string): Promise<AnswerSheet> {
  const items = await db.examPaperItem.findMany({
    where: { paperId },
    select: { id: true, question: { select: { type: true, options: { select: { id: true } } } } },
  });
  return new Map(
    items
      .filter((i) => i.question.type === "MULTIPLE_CHOICE")
      .map((i) => [i.id, new Set(i.question.options.map((o) => o.id))]),
  );
}

/**
 * Insert, or replace with a HIGHER seq — in one statement, so two batches
 * from the same machine racing each other cannot put an older snapshot over
 * a newer one. A submitted attempt is final. Returns whether a row changed.
 */
async function storeAttempt(
  db: Db,
  schoolId: string,
  sittingId: string,
  candidateId: string,
  deviceId: string,
  a: CbtAttemptSnapshot,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO cbt_attempts (
      id, school_id, sitting_id, candidate_id, device_id, seq, answers, answered_count,
      started_at, submitted_at, extra_minutes, focus_losses, first_received_at, last_received_at
    ) VALUES (
      gen_random_uuid()::text, ${schoolId}, ${sittingId}, ${candidateId}, ${deviceId}, ${a.seq},
      ${JSON.stringify(a.answers)}::jsonb, ${Object.keys(a.answers).length},
      (${a.startedAt}::timestamptz AT TIME ZONE 'UTC'),
      (${a.submittedAt}::timestamptz AT TIME ZONE 'UTC'),
      ${a.extraMinutes}, ${a.focusLosses},
      (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')
    )
    ON CONFLICT (candidate_id, device_id) DO UPDATE SET
      seq              = EXCLUDED.seq,
      answers          = EXCLUDED.answers,
      answered_count   = EXCLUDED.answered_count,
      started_at       = EXCLUDED.started_at,
      submitted_at     = EXCLUDED.submitted_at,
      extra_minutes    = EXCLUDED.extra_minutes,
      focus_losses     = EXCLUDED.focus_losses,
      last_received_at = EXCLUDED.last_received_at
    WHERE cbt_attempts.seq < EXCLUDED.seq AND cbt_attempts.submitted_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

/** `candidates`: studentId → candidate id, for the students named in `attempts` and on THIS sitting's register. */
export async function ingestAttempts(
  db: Db,
  schoolId: string,
  sittingId: string,
  deviceId: string,
  attempts: CbtAttemptSnapshot[],
  candidates: Map<string, string>,
  sheet: AnswerSheet,
): Promise<CbtSyncResultDto["results"]> {
  const results: CbtSyncResultDto["results"] = [];
  for (const attempt of attempts) {
    const candidateId = candidates.get(attempt.studentId);
    const base = { studentId: attempt.studentId, seq: attempt.seq };
    if (!candidateId) {
      results.push({ ...base, outcome: "REJECTED", reason: "NOT_ON_REGISTER" });
      continue;
    }
    if (!answersFit(sheet, attempt.answers)) {
      results.push({ ...base, outcome: "REJECTED", reason: "UNKNOWN_ANSWER" });
      continue;
    }
    const stored = await storeAttempt(db, schoolId, sittingId, candidateId, deviceId, attempt);
    results.push({ ...base, outcome: stored ? "STORED" : "ALREADY_STORED", reason: null });
  }
  return results;
}
