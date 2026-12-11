import { z } from "zod";

import type { CbtPackEnvelope } from "./cbt-pack.js";

// Online exams (CBT2) — the two public delivery endpoints (docs/modules/cbt.md
// D6, D9). No staff session: a lab machine downloads with the school's slug
// and the access code, and signs every batch of answers with a key only an
// unlocked machine holds (cbt-web-crypto.ts).

/** The request header carrying the batch's HMAC (base64). */
export const CBT_SIGNATURE_HEADER = "x-cbt-signature";

/** A machine sends at most this many students' attempts in one batch. */
export const CBT_SYNC_MAX_ATTEMPTS = 100;

/** GET /cbt-delivery/:slug/packs/:accessCode */
export interface CbtPackDownloadDto {
  envelope: CbtPackEnvelope;
}

const id = z.string().min(1).max(64);

export const cbtAttemptSnapshotSchema = z
  .object({
    studentId: id,
    // Goes up by one every time the machine saves; the highest one wins.
    seq: z.number().int().min(0).max(1_000_000),
    startedAt: z.string().datetime(),
    submittedAt: z.string().datetime().nullable(),
    extraMinutes: z.number().int().min(0).max(600),
    focusLosses: z.number().int().min(0).max(100_000),
    // { itemId: optionId } — every answer so far, not a diff.
    answers: z.record(id, id).refine((a) => Object.keys(a).length <= 500, "Too many answers."),
  })
  .strict();
export type CbtAttemptSnapshot = z.infer<typeof cbtAttemptSnapshotSchema>;

export const cbtSyncBatchSchema = z
  .object({
    deviceId: z.string().uuid(),
    attempts: z.array(cbtAttemptSnapshotSchema).min(1).max(CBT_SYNC_MAX_ATTEMPTS),
  })
  .strict();
export type CbtSyncBatch = z.infer<typeof cbtSyncBatchSchema>;

/**
 * STORED: this snapshot is now the server's copy. ALREADY_STORED: the server
 * holds this one or a later one (a repeat — nothing to do). REJECTED: never
 * going to be accepted (not on the register, or an answer that is not on the
 * paper); the machine stops sending it and keeps its own copy.
 */
export type CbtSyncOutcome = "STORED" | "ALREADY_STORED" | "REJECTED";

export interface CbtSyncResultDto {
  results: { studentId: string; seq: number; outcome: CbtSyncOutcome; reason: string | null }[];
}

// ---------------------------------------------------------------------------
// Recovery of answers a computer saved because the server refused them
// (docs/runbooks/cbt-go-live.md section 12). The file is SIGNED by the
// computer with the same key that signs a normal sync (derived from the
// unlock code), so only a computer that was unlocked for this exam can make
// one, and any edit breaks it. A member of staff submits it; the server
// checks every row exactly as a normal sync would, and records who did it.
// ---------------------------------------------------------------------------

export const CBT_RECOVERY_FILE_KIND = "school-kit-cbt-rejected-answers/2";
export const CBT_RECOVERY_MAX_PAYLOAD_CHARS = 90_000;

/** What the computer signs: one string, so the exact bytes are what is verified. */
export const cbtRecoveryPayloadSchema = z
  .object({
    exportId: z.string().uuid(),
    sittingId: id,
    deviceId: z.string().uuid(),
    savedAt: z.string().datetime(),
    attempts: z
      .array(cbtAttemptSnapshotSchema.extend({ reason: z.string().max(64).nullable() }).strict())
      .min(1)
      .max(CBT_SYNC_MAX_ATTEMPTS),
  })
  .strict();
export type CbtRecoveryPayload = z.infer<typeof cbtRecoveryPayloadSchema>;

export const cbtRecoveryFileSchema = z
  .object({
    kind: z.literal(CBT_RECOVERY_FILE_KIND),
    payload: z.string().min(2).max(CBT_RECOVERY_MAX_PAYLOAD_CHARS),
    signature: z.string().min(1).max(200),
  })
  .strict();
export type CbtRecoveryFile = z.infer<typeof cbtRecoveryFileSchema>;

/** POST /cbt/sittings/:id/recover-answers */
export interface CbtRecoveryResultDto {
  exportId: string;
  stored: number;
  alreadyStored: number;
  rejected: number;
  results: CbtSyncResultDto["results"];
}
