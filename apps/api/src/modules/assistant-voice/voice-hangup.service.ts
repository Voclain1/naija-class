import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { basePrisma, withTenant } from "@school-kit/db";

import { Sentry } from "../../observability/sentry.js";
import { VOICE_CONFIG, type VoiceConfig } from "./voice.config.js";
import { VoiceLedger } from "./voice-ledger.js";
import { VOICE_PROVIDER, VoiceProviderError, type VoiceProviderPort } from "./voice-provider.port.js";

// The provider-side hang-up worker (docs/modules/assistant-voice.md, "Provider-side hangup").
//
// WHAT IT GUARANTEES, AND WHAT IT DOES NOT. A session that ends for any reason, and that has a provider call id the
// SERVER recorded, is queued (assistant_voice_sessions.hangup_state = PENDING) in the same transaction that ends it.
// This worker asks the provider to end the call, at most MAX_ATTEMPTS times with backoff, and records the outcome. A
// process restart loses nothing: the queue is a table, a claim is a lease that lapses, and a per-minute sweep picks up
// whatever is due. After the last failed attempt the row is FAILED, logged at error level and reported to Sentry, and
// stays there for an operator; it is never retried silently for ever.
//
// It does NOT promise the provider ended the call: only that the provider answered success (or "already gone") to our
// request. Whether a provider call also ends when a credential expires is NOT known and is not relied on.
//
// Logs carry ids, counts and the provider's HTTP status only. No audio, text or credential exists here.

export const HANGUP_MAX_ATTEMPTS = 5;
/** Delay before attempt n+1 after attempt n failed (seconds). */
export const HANGUP_BACKOFF_SECONDS = [15, 60, 300, 1_800];
const LEASE_SECONDS = 60;
const BATCH = 20;
const NUDGE_DELAY_MS = 2_000;

@Injectable()
export class VoiceHangupService {
  private readonly logger = new Logger(VoiceHangupService.name);

  constructor(
    @Inject(VOICE_CONFIG) private readonly config: VoiceConfig,
    private readonly ledger: VoiceLedger,
    @Optional() @Inject(VOICE_PROVIDER) private readonly provider: VoiceProviderPort | null = null,
  ) {
    ledger.onHangupQueued = (schoolId) => {
      const timer = setTimeout(() => void this.processSchool(schoolId).catch(() => undefined), NUDGE_DELAY_MS);
      timer.unref?.();
    };
  }

  /** Recovery after a restart or a lost nudge: every school the queue says has work. */
  @Cron("* * * * *")
  async sweep(): Promise<number> {
    if (!this.config.providerHangup) return 0;
    const schools = await basePrisma.school.findMany({ where: { voiceHangupPending: true }, select: { id: true } });
    let done = 0;
    for (const s of schools) done += await this.processSchool(s.id).catch((e: unknown) => {
      this.logger.error(`Voice hangup sweep failed for school=${s.id}: ${e instanceof Error ? e.name : "error"}`);
      return 0;
    });
    return done;
  }

  /** Claims what is due at one school, asks the provider, records each result. Returns how many calls were ended. */
  async processSchool(schoolId: string): Promise<number> {
    const end = this.provider?.endCall?.bind(this.provider);
    if (!this.config.providerHangup || !end) return 0;
    const now = new Date(this.ledger.now());
    // 1. Claim (a lease: if this process dies before recording, the row is due again when the lease lapses).
    const claimed = await withTenant(schoolId, async (db) => {
      const due = await db.assistantVoiceSession.findMany({
        where: { schoolId, hangupState: "PENDING", hangupNextAt: { lte: now }, providerCallId: { not: null } },
        orderBy: { hangupNextAt: "asc" },
        take: BATCH,
        select: { id: true, providerCallId: true, hangupAttempts: true },
      });
      const mine: typeof due = [];
      for (const row of due) {
        const r = await db.assistantVoiceSession.updateMany({
          where: { id: row.id, schoolId, hangupState: "PENDING", hangupAttempts: row.hangupAttempts },
          data: { hangupAttempts: { increment: 1 }, hangupNextAt: new Date(now.getTime() + LEASE_SECONDS * 1000) },
        });
        if (r.count === 1) mine.push({ ...row, hangupAttempts: row.hangupAttempts + 1 });
      }
      return mine;
    }, { label: "assistant-voice-hangup-claim" });

    // 2. Ask the provider, outside any transaction.
    let ended = 0;
    const results: Array<{ id: string; attempts: number; ok: boolean; status: number | null }> = [];
    for (const row of claimed) {
      try {
        await end(row.providerCallId!);
        results.push({ id: row.id, attempts: row.hangupAttempts, ok: true, status: null });
        ended += 1;
      } catch (e) {
        results.push({ id: row.id, attempts: row.hangupAttempts, ok: false, status: e instanceof VoiceProviderError ? e.status : null });
      }
    }

    // 3. Record, and clear the school's flag only while holding its row lock and seeing nothing left to do.
    await withTenant(schoolId, async (db) => {
      const finished = new Date(this.ledger.now());
      for (const r of results) {
        if (r.ok) {
          await db.assistantVoiceSession.updateMany({ where: { id: r.id, schoolId }, data: { hangupState: "DONE", hangupFinishedAt: finished, hangupNextAt: null, hangupLastStatus: null } });
          this.logger.log(`Voice hangup done: school=${schoolId} session=${r.id} attempts=${r.attempts}`);
        } else if (r.attempts >= HANGUP_MAX_ATTEMPTS) {
          await db.assistantVoiceSession.updateMany({ where: { id: r.id, schoolId }, data: { hangupState: "FAILED", hangupFinishedAt: finished, hangupNextAt: null, hangupLastStatus: r.status } });
          this.logger.error(`Voice hangup FAILED after ${r.attempts} attempts: school=${schoolId} session=${r.id} status=${r.status ?? "none"}`);
          Sentry.captureMessage("Voice provider hang-up failed after retries", { level: "error", tags: { component: "voice-hangup" }, extra: { schoolId, sessionId: r.id, attempts: r.attempts, status: r.status } });
        } else {
          const wait = HANGUP_BACKOFF_SECONDS[Math.min(r.attempts - 1, HANGUP_BACKOFF_SECONDS.length - 1)]!;
          await db.assistantVoiceSession.updateMany({ where: { id: r.id, schoolId }, data: { hangupNextAt: new Date(finished.getTime() + wait * 1000), hangupLastStatus: r.status } });
          this.logger.warn(`Voice hangup will retry: school=${schoolId} session=${r.id} attempt=${r.attempts} status=${r.status ?? "none"} in=${wait}s`);
        }
      }
      await db.$queryRaw`SELECT id FROM schools WHERE id = ${schoolId} FOR UPDATE`;
      const left = await db.assistantVoiceSession.count({ where: { schoolId, hangupState: "PENDING" } });
      if (left === 0) await db.school.update({ where: { id: schoolId }, data: { voiceHangupPending: false } });
    }, { label: "assistant-voice-hangup-record" });
    return ended;
  }
}
