import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { basePrisma, withTenant } from "@school-kit/db";

import { PaymentsService } from "./payments.service.js";
import { RECEIPT_AUTO_RETRY_WINDOW_DAYS, RECEIPT_MAX_AUTO_ATTEMPTS, receiptBackoffMs } from "./receipt-state.js";

// The durable half of receipt reliability (issue #581, docs/direct-bank-transfer-api.md §15).
//
// Every payment path issues its receipt right after the money commits, in the same process. That is the
// fast path. This job is the safety net for the two ways it can be missed: storage or rendering failed at
// that moment (the payment carries an attempt count and error class), or the process stopped between the
// commit and the issue (the payment carries nothing). Either way the payment is found by its state — a
// confirmed, applied payment with no receipt number — and issued through the SAME idempotent path, which
// locks the payment row and re-checks, so a race with the fast path or another API process can never
// produce two numbers.
//
// It never touches money, only the receipt. Payments older than the window, and payments past the
// attempt limit, are left for staff (status FAILED with a retry action).

const GRACE_MS = 45_000; // let the fast path finish first
const BATCH_PER_SCHOOL = 25;
const SCHOOLS_PER_RUN = 500;

@Injectable()
export class ReceiptRetryService {
  private readonly logger = new Logger(ReceiptRetryService.name);
  private running = false;

  constructor(private readonly payments: PaymentsService) {}

  @Cron("*/1 * * * *", { waitForCompletion: true })
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch (err) {
      this.logger.error(`Receipt retry run failed: ${String(err)}`);
    } finally {
      this.running = false;
    }
  }

  /** One pass over the schools; returns how many receipts were issued. Exposed for tests and operators. */
  async runOnce(now: Date = new Date(), schoolIds?: string[]): Promise<{ issued: number; attempted: number }> {
    // `schools` has no RLS; everything per school runs under that school's own GUC.
    // `schoolIds` scopes a run to given schools (tests, operators); production passes nothing.
    const schools = await basePrisma.school.findMany({
      where: { status: "ACTIVE", ...(schoolIds?.length ? { id: { in: schoolIds } } : {}) },
      select: { id: true },
      take: SCHOOLS_PER_RUN,
      orderBy: { id: "asc" },
    });
    let issued = 0;
    let attempted = 0;
    for (const { id: schoolId } of schools) {
      const due = await withTenant(schoolId, (db) =>
        db.$queryRaw<{ id: string; receipt_attempts: number; receipt_last_attempt_at: Date | null }[]>`
          SELECT id, receipt_attempts, receipt_last_attempt_at FROM payments
           WHERE school_id = ${schoolId} AND status = 'SUCCESS' AND receipt_number IS NULL
             AND COALESCE(allocated_kobo, amount) > 0
             AND receipt_attempts < ${RECEIPT_MAX_AUTO_ATTEMPTS}
             AND created_at <= ${new Date(now.getTime() - GRACE_MS)}
             AND created_at >= ${new Date(now.getTime() - RECEIPT_AUTO_RETRY_WINDOW_DAYS * 86_400_000)}
           ORDER BY created_at ASC
           LIMIT ${BATCH_PER_SCHOOL * 2}`,
      );
      let taken = 0;
      for (const row of due) {
        if (taken >= BATCH_PER_SCHOOL) break;
        // Exponential backoff between failed attempts; a never-attempted payment is due now.
        if (row.receipt_last_attempt_at && now.getTime() - row.receipt_last_attempt_at.getTime() < receiptBackoffMs(row.receipt_attempts)) {
          continue;
        }
        taken += 1;
        attempted += 1;
        if (await this.payments.tryIssueReceipt(schoolId, row.id)) issued += 1;
      }
    }
    if (attempted > 0) this.logger.log(`Receipt retry: ${issued} issued of ${attempted} attempted.`);
    return { issued, attempted };
  }
}
