import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { basePrisma, withTenant } from "@school-kit/db";

import {
  archiveRetryDelayMs,
  PaymentLinkInvalidationService,
} from "./payment-link-invalidation.service.js";

// Phase 2 / C7 — durable retry for stuck Paystack archival (PR #605).
//
// Follows the ReportExportSweeperService pattern exactly: a system cron with
// no tenant; lists school ids with basePrisma (`schools` has no RLS); does
// every read/write under that school's own withTenant GUC; per-school
// try/catch so one school's failure never aborts the sweep. Registered in
// InvoicesModule, so the @Cron only fires when ScheduleModule is imported —
// SCHEDULED_JOBS=off (rehearsal copies of production) disables it, and the
// copy never calls Paystack.
//
// Cadence: every 15 minutes. A stuck link blocks replacement-link creation
// for up to 7 days without this; 15 minutes bounds the blockage to about
// half an hour after a transient Paystack failure.
//
// Eligible work (finding 3, phase 9): ARCHIVE_PENDING links AND PAID links
// whose provider request is not yet archived (archivedAt null, requestCode
// present). A PAID link whose event-driven archival failed must be retried
// durably exactly like a pending one; successful archival stamps archivedAt
// and preserves the PAID financial status (markArchived never rewrites it).
// Retry-due selection happens in SQL BEFORE the per-school batch limit:
// backoff varies by retryCount, so ordering by lastAttemptAt and limiting
// first let not-yet-due links starve due ones run after run. Due buckets
// are generated from archiveRetryDelayMs so selection cannot drift from
// the backoff formula. The global budget is then allocated round-robin
// across schools (per-school cap 10).
//
// Cross-run fairness (phase 10): round-robin alone serves the first
// GLOBAL_CAP due schools in list order, so with a fixed id-ascending order
// due schools past position GLOBAL_CAP starved on every run while the
// first schools stayed due (exactly the provider-outage scenario). The
// school list is therefore rotated by GLOBAL_CAP positions per 15-minute
// cron slot (rotationOffset below): successive windows are adjacent arcs,
// so ceil(S/GLOBAL_CAP) consecutive slots cover all S schools, and a
// school inside a slot's window has at most GLOBAL_CAP-1 schools ahead of
// it in rotated order — round-robin's first pass always reaches it if due.
// A continuously-due school is allocated within ceil(S/GLOBAL_CAP) slots
// (S=101 -> 2 slots) regardless of due-set churn or backlog depth.
// Stateless and clock-derived: restarts lose nothing, same-slot
// overlapping runs allocate identically (the lease claim in
// archivePending prevents duplicate provider effect, and the sweeper's
// expected-lastAttemptAt guard prevents an overlapping run re-attempting
// after a failure, bypassing backoff). Assumes a run starts each slot
// while the API is up — do not add waitForCompletion or a skip-if-running
// lock to this job without revisiting this bound.
//
// Backoff per link (from retryCount): 5 min, 10 min, 20 min, … capped at
// 6 h. The sweeper never gives up automatically — the provider URL stays
// live until Paystack confirms archival, so abandoning the retry would
// silently accept a live payment URL. After retryCount >= 20 the run logs an
// error (staff visibility is the stuck-link list) and keeps retrying at the
// 6 h cap. Holds no in-memory state: a restart mid-run loses nothing; the
// next run picks the link up again.

interface DueLink {
  id: string;
  invoiceId: string;
  retryCount: number;
  lastAttemptAt: Date;
}

const PER_SCHOOL_CAP = 10;
const GLOBAL_CAP = 100;
const SLOT_MS = 15 * 60_000; // must match the @Cron cadence below

/** Deterministic cross-run rotation offset (see header). Pure; unit-tested. */
export function rotationOffset(now: Date, schoolCount: number): number {
  if (schoolCount <= 1) return 0;
  const slot = Math.floor(now.getTime() / SLOT_MS);
  return (((slot % schoolCount) + schoolCount) % schoolCount) * GLOBAL_CAP % schoolCount;
}

/** Due buckets: retryCount c is due once lastAttemptAt <= now - delay(c). */
function dueBuckets(now: Date) {
  const buckets = [0, 1, 2, 3, 4, 5, 6].map((count) => ({
    retryCount: count === 0 ? { lte: 0 } : count,
    lastAttemptAt: { lte: new Date(now.getTime() - archiveRetryDelayMs(count)) },
  }));
  return [
    ...buckets,
    {
      retryCount: { gte: 7 },
      lastAttemptAt: { lte: new Date(now.getTime() - archiveRetryDelayMs(7)) },
    },
  ];
}

@Injectable()
export class PaymentLinkArchiveSweeperService {
  private readonly logger = new Logger(PaymentLinkArchiveSweeperService.name);

  constructor(private readonly invalidation: PaymentLinkInvalidationService) {}

  // Named (not the repo's usual bare @Cron): @nestjs/schedule 6.x registers
  // an unnamed cron under a random UUID, so a name is the only way the
  // registration — and the job itself, for operators — is addressable. The
  // C7 spec asserts the "sweepStuckLinks" key exists (cf. the "nightly"
  // precedent in scheduled-jobs.spec.ts).
  @Cron("*/15 * * * *", { name: "sweepStuckLinks" })
  async sweepStuckLinks(now: Date = new Date()): Promise<number> {
    const listed = await basePrisma.school.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    const offset = rotationOffset(now, listed.length);
    const schools = [...listed.slice(offset), ...listed.slice(0, offset)];

    // Phase 1: collect retry-due work per school (due filter in SQL,
    // before the per-school cap). One school's read failure is isolated.
    const dueBySchool = new Map<string, DueLink[]>();
    for (const { id: schoolId } of schools) {
      try {
        const due = await this.dueLinks(schoolId, now);
        if (due.length > 0) dueBySchool.set(schoolId, due);
      } catch (err) {
        this.logger.error(`payment-link archive sweep failed for school ${schoolId}: ${String(err)}`);
      }
    }

    // Phase 2: allocate the global budget round-robin so every school
    // with due work makes progress in the same run.
    const allocated = new Map<string, DueLink[]>();
    let budget = GLOBAL_CAP;
    let progressed = true;
    while (budget > 0 && progressed) {
      progressed = false;
      for (const [schoolId, due] of dueBySchool) {
        if (budget === 0) break;
        const taken = allocated.get(schoolId) ?? [];
        if (taken.length < due.length) {
          taken.push(due[taken.length]!);
          allocated.set(schoolId, taken);
          budget -= 1;
          progressed = true;
        }
      }
    }

    // Phase 3: archive per school; failure isolation as before.
    let attempted = 0;
    for (const [schoolId, links] of allocated) {
      try {
        for (const link of links) {
          if (link.retryCount >= 20) {
            this.logger.error(
              `payment-link archive stuck for school ${schoolId}, invoice ${link.invoiceId}, link ${link.id}: ${link.retryCount} failed attempts; still retrying at the 6 h cap`,
            );
          }
        }
        // One archival implementation, two triggers: the sweeper passes
        // exactly the retry-due link ids plus the lastAttemptAt observed
        // at selection, so an overlapping run/manual attempt that already
        // ran (success or failure) is not re-attempted past backoff.
        await this.invalidation.archivePending(
          schoolId,
          undefined,
          undefined,
          links.map((l) => l.id),
          new Map(links.map((l) => [l.id, l.lastAttemptAt])),
        );
        attempted += links.length;
      } catch (err) {
        this.logger.error(`payment-link archive sweep failed for school ${schoolId}: ${String(err)}`);
      }
    }
    if (attempted > 0) {
      this.logger.log(
        `payment-link archive sweep: attempted ${attempted} stuck link(s) (rotation offset ${offset}/${listed.length})`,
      );
    }
    return attempted;
  }

  private async dueLinks(schoolId: string, now: Date): Promise<DueLink[]> {
    return withTenant(schoolId, (db) =>
      db.paymentLink.findMany({
        where: {
          schoolId,
          status: { in: ["ARCHIVE_PENDING", "PAID"] },
          requestCode: { not: null },
          archivedAt: null,
          OR: dueBuckets(now),
        },
        select: { id: true, invoiceId: true, retryCount: true, lastAttemptAt: true },
        orderBy: [{ lastAttemptAt: "asc" }, { id: "asc" }],
        take: PER_SCHOOL_CAP,
      }),
    );
  }
}
