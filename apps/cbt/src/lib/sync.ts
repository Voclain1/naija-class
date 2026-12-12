import { CBT_RECOVERY_FILE_KIND, CBT_SYNC_MAX_ATTEMPTS, signSyncBody, type CbtCryptoKey } from "@school-kit/types";

import { DeliveryError, OfflineError, sendAnswers } from "./api";
import { toSnapshot, type LocalAttempt } from "./attempt";
import { attemptsFor, clearRejection, conflictsFor, deviceId, getSyncKey, markSent, sentFor } from "./store";

// Sending a sitting's saved answers (docs/modules/cbt.md D6): every attempt on
// this machine whose newest copy the server has not confirmed, in batches.
// Safe to run at any moment, as often as liked: the server keeps the highest
// copy, so a batch sent twice changes nothing.

export type SyncState =
  | { kind: "SENT"; pending: 0 }
  // The school REFUSED some saved answers. Never reported as sent: they stay on this computer and need a person.
  | { kind: "REJECTED"; pending: number; rejected: number; reasons: string[] }
  | { kind: "PENDING"; pending: number; reason: "OFFLINE" | "NO_KEY" | "ERROR" | "QUEUED"; message: string | null };

/** Attempts whose newest copy is not yet on the server (rejected ones never will be). */
export function unsent(attempts: LocalAttempt[], sent: Map<string, { sentSeq: number; rejected: string | null }>) {
  return attempts.filter((a) => {
    const s = sent.get(a.key);
    return !s?.rejected && a.seq > (s?.sentSeq ?? 0);
  });
}

/**
 * Largest request body the exam service is sent. The API's JSON body limit is
 * Express's default 100 kB, and the count cap alone (100 attempts) does not
 * keep a batch under it: 40 saved attempts of a 100-question paper is ~300 kB,
 * which would be refused (413) on every try, for ever, because the same first
 * batch is rebuilt each round. So batches are cut by size as well as count.
 */
export const MAX_BATCH_BYTES = 64_000;

/** Splits attempts into batches that stay under both the count and the byte cap (a single over-large attempt still goes alone). */
export function batchesOf<A extends { answers: Record<string, string> }>(
  attempts: A[],
  maxCount: number = CBT_SYNC_MAX_ATTEMPTS,
  maxBytes: number = MAX_BATCH_BYTES,
): A[][] {
  const batches: A[][] = [];
  let current: A[] = [];
  let bytes = 0;
  for (const a of attempts) {
    // Each answer is `"<uuid>":"<uuid>",` = 77 bytes; plus the fixed fields.
    const size = Object.keys(a.answers).length * 77 + 300;
    if (current.length > 0 && (current.length >= maxCount || bytes + size > maxBytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(a);
    bytes += size;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Attempts the school refused for good (not on the register, or an answer not on the paper). Never retried by themselves. */
export function rejectedOf(attempts: LocalAttempt[], sent: Map<string, { rejected: string | null }>) {
  return attempts.filter((a) => sent.get(a.key)?.rejected);
}

async function settle(sittingId: string, pending: number, otherwise: SyncState): Promise<SyncState> {
  const sent = await sentFor(sittingId);
  const rejected = rejectedOf(await attemptsFor(sittingId), sent);
  if (rejected.length === 0) return otherwise;
  return { kind: "REJECTED", pending, rejected: rejected.length, reasons: [...new Set(rejected.map((a) => sent.get(a.key)!.rejected!))] };
}

export async function syncSitting(slug: string, sittingId: string, key?: CbtCryptoKey | null): Promise<SyncState> {
  const waiting = unsent(await attemptsFor(sittingId), await sentFor(sittingId));
  if (waiting.length === 0) return settle(sittingId, 0, { kind: "SENT", pending: 0 });
  const signingKey = key ?? (await getSyncKey(sittingId));
  if (!signingKey) return { kind: "PENDING", pending: waiting.length, reason: "NO_KEY", message: null };
  const device = await deviceId();

  for (const batch of batchesOf(waiting)) {
    try {
      const { results } = await sendAnswers(
        slug,
        sittingId,
        { deviceId: device, attempts: batch.map(toSnapshot) },
        (body) => signSyncBody(signingKey, body),
      );
      for (const r of results) {
        const attempt = batch.find((a) => a.studentId === r.studentId);
        if (attempt) await markSent(attempt.key, sittingId, r.seq, r.outcome === "REJECTED" ? (r.reason ?? "REJECTED") : null);
      }
    } catch (e) {
      const pending = waiting.length;
      // A refusal already on record still outranks a transient failure: it needs a person.
      if (e instanceof OfflineError) return settle(sittingId, pending, { kind: "PENDING", pending, reason: "OFFLINE", message: null });
      return settle(sittingId, pending, {
        kind: "PENDING",
        pending,
        reason: "ERROR",
        message: e instanceof DeliveryError ? e.message : "Could not send.",
      });
    }
  }
  const left = unsent(await attemptsFor(sittingId), await sentFor(sittingId)).length;
  // Anything left was chosen while the batch was in flight; the next round takes it.
  return settle(
    sittingId,
    left,
    left === 0 ? { kind: "SENT", pending: 0 } : { kind: "PENDING", pending: left, reason: "QUEUED", message: null },
  );
}

/** For the screens: a short line about where the answers are. */
export function describeSync(state: SyncState | null): string {
  if (!state) return "";
  if (state.kind === "SENT") return "All answers sent to the school";
  if (state.kind === "REJECTED") {
    const n = `${state.rejected} student${state.rejected === 1 ? "'s" : "s'"} answers`;
    return `${n} NOT accepted by the school (${state.reasons.map(describeRejection).join("; ")}). They are safe on this computer. Tell the invigilator.`;
  }
  const n = `${state.pending} student${state.pending === 1 ? "'s" : "s'"} answers`;
  if (state.reason === "OFFLINE") return `${n} saved on this computer — will send when the internet is back`;
  if (state.reason === "QUEUED") return "Sending answers…";
  if (state.reason === "NO_KEY") return `${n} saved on this computer — type the unlock code to send them`;
  return `${n} saved on this computer — ${state.message ?? "could not send"}`;
}

/** Why the school refused, in words an invigilator can act on. */
export function describeRejection(reason: string): string {
  if (reason === "NOT_ON_REGISTER") return "the student is not on this exam's register";
  if (reason === "UNKNOWN_ANSWER") return "an answer does not match the exam paper — this computer may hold an old copy of the exam";
  return "refused";
}

/** Lets refused attempts be sent again (after the invigilator downloaded the exam afresh or fixed the register). */
export async function retryRejected(sittingId: string): Promise<number> {
  const rejected = rejectedOf(await attemptsFor(sittingId), await sentFor(sittingId));
  for (const a of rejected) await clearRejection(a.key);
  return rejected.length;
}

export class NoSigningKeyError extends Error {
  constructor() {
    super("This computer no longer holds the exam's unlock key, so it cannot make a file the school will accept. Unlock the exam again with the unlock code, then save the copy.");
    this.name = "NoSigningKeyError";
  }
}

/**
 * The refused answers as SIGNED files the school can import (docs/runbooks/cbt-go-live.md
 * section 12), so nothing depends on this computer alone. Signed with the same key that
 * signs a sync (derived from the unlock code): the school only accepts a file made by a
 * computer unlocked for that exam, and any edit breaks it. Without the key there is NO
 * unsigned fallback: it refuses, and the answers stay on this computer. One file per
 * request-sized chunk (the school's request limit), each with its own export id.
 */
export async function rejectedAnswersFiles(sittingId: string): Promise<string[]> {
  const key = await getSyncKey(sittingId);
  if (!key) throw new NoSigningKeyError();
  const sent = await sentFor(sittingId);
  const rejected = rejectedOf(await attemptsFor(sittingId), sent);
  const device = await deviceId();
  const files: string[] = [];
  for (const chunk of batchesOf(rejected, CBT_SYNC_MAX_ATTEMPTS, 40_000)) {
    const payload = JSON.stringify({
      exportId: crypto.randomUUID(),
      sittingId,
      deviceId: device,
      savedAt: new Date().toISOString(),
      attempts: chunk.map((a) => ({ ...toSnapshot(a), reason: sent.get(a.key)!.rejected })),
    });
    files.push(JSON.stringify({ kind: CBT_RECOVERY_FILE_KIND, payload, signature: await signSyncBody(key, payload) }));
  }
  return files;
}

/** A competing copy uses a stable separate recovery identity, never the original device identity. */
export async function conflictAnswerFile(sittingId: string, id: string): Promise<string> {
  const key = await getSyncKey(sittingId);
  if (!key) throw new NoSigningKeyError();
  const copy = (await conflictsFor(sittingId)).find((item) => item.id === id);
  if (!copy) throw new Error("Recovery copy unavailable");
  const payload = JSON.stringify({
    exportId: copy.id,
    sittingId,
    deviceId: copy.id,
    savedAt: new Date().toISOString(),
    attempts: [{ ...toSnapshot(copy.attempt), reason: "LOCAL_CONFLICT" }],
  });
  return JSON.stringify({ kind: CBT_RECOVERY_FILE_KIND, payload, signature: await signSyncBody(key, payload) });
}
