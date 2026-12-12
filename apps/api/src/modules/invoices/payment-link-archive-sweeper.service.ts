import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { basePrisma, withTenant } from "@school-kit/db";

import {
  nextArchiveRetryAt,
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
// Backoff per link (from retryCount): 5 min, 10 min, 20 min, … capped at
// 6 h. The sweeper never gives up automatically — the provider URL stays
// live until Paystack confirms archival, so abandoning the retry would
// silently accept a live payment URL. After retryCount >= 20 the run logs an
// error (staff visibility is the stuck-link list) and keeps retrying at the
// 6 h cap. Holds no in-memory state: a restart mid-run loses nothing; the
// next run picks the link up again.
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
    const schools = await basePrisma.school.findMany({ select: { id: true } });
    let attempted = 0;
    for (const { id: schoolId } of schools) {
      if (attempted >= 100) break;
      try {
        attempted += await this.sweepSchool(schoolId, now, 100 - attempted);
      } catch (err) {
        this.logger.error(`payment-link archive sweep failed for school ${schoolId}: ${String(err)}`);
      }
    }
    if (attempted > 0) this.logger.log(`payment-link archive sweep: attempted ${attempted} stuck link(s)`);
    return attempted;
  }

  private async sweepSchool(schoolId: string, now: Date, budget: number): Promise<number> {
    const links = await withTenant(schoolId, (db) =>
      db.paymentLink.findMany({
        where: { schoolId, status: "ARCHIVE_PENDING", requestCode: { not: null }, archivedAt: null },
        select: { id: true, invoiceId: true, retryCount: true, lastAttemptAt: true },
        orderBy: { lastAttemptAt: "asc" },
        take: Math.min(10, budget),
      }),
    );
    const eligible = links.filter(
      (link) => !link.lastAttemptAt || now >= nextArchiveRetryAt(link.lastAttemptAt, link.retryCount, now),
    );
    if (eligible.length === 0) return 0;
    for (const link of eligible) {
      if (link.retryCount >= 20) {
        this.logger.error(
          `payment-link archive stuck for school ${schoolId}, invoice ${link.invoiceId}, link ${link.id}: ${link.retryCount} failed attempts; still retrying at the 6 h cap`,
        );
      }
    }
    // One archival implementation, two triggers: the sweeper passes exactly
    // the backoff-eligible link ids; archivePending does the GET-verify,
    // the POST, the failure accounting and the audit rows.
    await this.invalidation.archivePending(schoolId, undefined, undefined, eligible.map((l) => l.id));
    return eligible.length;
  }
}
