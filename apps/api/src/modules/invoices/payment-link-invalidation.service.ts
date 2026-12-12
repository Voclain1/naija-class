import { Injectable, Logger } from "@nestjs/common";

import { type PrismaClient, withTenant } from "@school-kit/db";

import { PaystackService } from "../../common/paystack/paystack.service.js";

/**
 * Backoff for a stuck ARCHIVE_PENDING link (PR #605 phase 2, C7):
 * 5 min, 10 min, 20 min, 40 min, 80 min, … capped at 6 h. `retryCount` is the
 * number of failed attempts so far. The sweeper never gives up automatically:
 * a link leaves ARCHIVE_PENDING only by provider-confirmed archival, by a
 * GET that shows it already archived, or by its own expiry (after which it no
 * longer blocks replacement-link creation).
 */
export function archiveRetryDelayMs(retryCount: number): number {
  const minutes = Math.min(5 * 2 ** Math.max(0, retryCount), 360);
  return minutes * 60_000;
}

export function nextArchiveRetryAt(lastAttemptAt: Date | null, retryCount: number, now: Date = new Date()): Date {
  if (!lastAttemptAt) return now;
  return new Date(lastAttemptAt.getTime() + archiveRetryDelayMs(retryCount));
}

@Injectable()
export class PaymentLinkInvalidationService {
  private readonly logger = new Logger(PaymentLinkInvalidationService.name);

  constructor(private readonly paystack: PaystackService) {}

  async markForArchive(
    db: PrismaClient,
    schoolId: string,
    invoiceId: string,
    exceptLinkId?: string,
    changedInstallmentId?: string | null,
  ): Promise<number> {
    const links = await db.paymentLink.findMany({
      where: {
        schoolId,
        invoiceId,
        status: "LIVE",
        ...(changedInstallmentId ? { OR: [{ installmentId: null }, { installmentId: changedInstallmentId }] } : {}),
        ...(exceptLinkId ? { id: { not: exceptLinkId } } : {}),
      },
      select: { id: true },
    });
    if (links.length === 0) return 0;
    await db.$executeRaw`UPDATE payment_links SET invalidated_at = COALESCE(invalidated_at, now())
      WHERE school_id = ${schoolId} AND id = ANY(${links.map(({ id }) => id)}::text[]) AND status = 'LIVE'`;
    await db.paymentLink.updateMany({
      where: { id: { in: links.map(({ id }) => id) }, status: "LIVE" },
      data: { status: "ARCHIVE_PENDING", hostedUrl: null, lastAttemptAt: new Date() },
    });
    await db.auditLog.createMany({
      data: links.map(({ id }) => ({
        schoolId,
        userId: null,
        action: "payment-link.archive-pending",
        entityType: "payment_link",
        entityId: id,
        metadata: { invoiceId, reason: "invoice-balance-changed" },
      })),
    });
    return links.length;
  }

  /**
   * Archive every ARCHIVE_PENDING (or PAID-awaiting-archive) link for a school
   * (optionally one invoice). GET-verify first: if Paystack already shows the
   * request archived, the local row is marked ARCHIVED without a second POST —
   * the classic lost-response case. `onlyEligibleBefore` bounds the run to
   * links whose backoff has elapsed (event-driven callers omit it and retry
   * everything, as before); `onlyLinkIds` bounds it to an explicit set (the
   * sweeper passes exactly the backoff-eligible ids it computed).
   */
  async archivePending(
    schoolId: string,
    invoiceId?: string,
    onlyEligibleBefore?: Date,
    onlyLinkIds?: string[],
  ): Promise<void> {
    const links = await withTenant(schoolId, (db) =>
      db.paymentLink.findMany({
        where: {
          schoolId,
          ...(invoiceId ? { invoiceId } : {}),
          ...(onlyLinkIds ? { id: { in: onlyLinkIds } } : {}),
          requestCode: { not: null },
          archivedAt: null,
          status: { in: ["ARCHIVE_PENDING", "PAID"] },
          ...(onlyEligibleBefore ? { lastAttemptAt: { lte: onlyEligibleBefore } } : {}),
        },
        select: { id: true, invoiceId: true, requestCode: true, status: true, retryCount: true, lastAttemptAt: true },
      }),
    );

    for (const link of links) {
      if (!link.requestCode) continue;
      // A backoff-eligible link is claimed by stamping lastAttemptAt first:
      // a concurrent sweeper run (or a manual retry) that already claimed it
      // sees a fresh timestamp and skips it. The row state is the lock.
      const claimed = await withTenant(schoolId, (db) =>
        db.paymentLink.updateMany({
          where: { id: link.id, schoolId, status: link.status, lastAttemptAt: link.lastAttemptAt },
          data: { lastAttemptAt: new Date() },
        }),
      );
      if (claimed.count === 0) continue;
      try {
        const remote = await this.paystack.getPaymentRequest(link.requestCode);
        if (remote.archived) {
          await this.markArchived(schoolId, link);
          continue;
        }
        await this.paystack.archivePaymentRequest(link.requestCode);
        await this.markArchived(schoolId, link);
      } catch (error) {
        this.logger.error(`Payment-link archive failed for ${link.id}: ${String(error)}`);
        await withTenant(schoolId, (db) =>
          db.paymentLink.update({
            where: { id: link.id },
            data: {
              failureCode: "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED",
              retryCount: { increment: 1 },
              lastAttemptAt: new Date(),
            },
          }),
        );
      }
    }
  }

  private async markArchived(
    schoolId: string,
    link: { id: string; invoiceId: string; requestCode: string | null; status: string },
  ): Promise<void> {
    await withTenant(schoolId, async (db) => {
      const details = { archivedAt: new Date(), hostedUrl: null, failureCode: null, lastAttemptAt: new Date() };
      const archived = await db.paymentLink.updateMany({
        where: { id: link.id, schoolId, status: "ARCHIVE_PENDING" },
        data: { ...details, status: "ARCHIVED" },
      });
      // PAID links keep their PAID financial status; only archivedAt is
      // stamped. Exactly one successful-archival audit per completed link:
      // if neither update matched (status moved mid-flight), write none.
      const paidArchived = archived.count
        ? { count: 0 }
        : await db.paymentLink.updateMany({
            where: { id: link.id, schoolId, status: "PAID" }, data: details,
          });
      if (!archived.count && !paidArchived.count) return;
      await db.auditLog.create({
        data: {
          schoolId,
          userId: null,
          action: "payment-link.archive",
          entityType: "payment_link",
          entityId: link.id,
          metadata: { invoiceId: link.invoiceId, requestCode: link.requestCode },
        },
      });
    });
  }
}
