import { randomUUID } from "node:crypto";

import { Injectable, Logger } from "@nestjs/common";

import { Prisma, type PrismaClient, withTenant } from "@school-kit/db";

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

/**
 * Exclusive archival attempt ownership (PR #605 phase 10).
 *
 * The previous claim was only a `lastAttemptAt` stamp: a second caller that
 * read the row after the first caller stamped it matched its own claim
 * predicate and acquired the same attempt, so event-driven, scheduled and
 * manual archival could overlap on one link.
 *
 * Ownership is now a lease token stored in `failureCode` (no migration;
 * the column is not exposed in staff DTOs and is cleared on completion,
 * restored to the failure code on failure). A claim is one conditional
 * UPDATE that succeeds only when the link is unarchived, in an archivable
 * status, and either unclaimed or claimed longer ago than the lease
 * (worker termination / timeout recovery). Provider calls are capped at
 * 15 s each (GET + POST), so a 2-minute lease cannot expire under a live
 * worker; no database transaction is held across provider calls.
 *
 * Completion and failure recording are conditional on still holding the
 * token AND `archivedAt IS NULL`, for both ARCHIVE_PENDING and PAID. A
 * stale worker whose lease was recovered therefore cannot overwrite
 * successful archival metadata, increment retry counters, record a
 * failure, or write a second audit after another worker completes. The
 * successful transition and its audit row commit in one transaction, so
 * exactly one successful local archival transition and one successful
 * archival audit exist per link. That is a local guarantee only: if a
 * lease expires while the original provider POST is still in flight, the
 * recovering worker's GET-verify normally sees the request archived and
 * does not POST again, but external provider exactly-once execution is
 * not claimed — a duplicate provider archive POST remains possible in
 * that narrow window and is idempotent provider-side (archiving an
 * archived request), with local state/audit still exactly-once.
 */
export const ARCHIVE_CLAIM_PREFIX = "ARCHIVE_CLAIM:";
export const ARCHIVE_CLAIM_LEASE_MS = 120_000;
export const ARCHIVE_FAILURE_CODE = "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED";

export async function claimArchiveAttempt(
  db: PrismaClient,
  schoolId: string,
  linkId: string,
  options?: { allowLive?: boolean; now?: Date; expectedLastAttemptAt?: Date },
): Promise<string | null> {
  const now = options?.now ?? new Date();
  const token = `${ARCHIVE_CLAIM_PREFIX}${randomUUID()}`;
  const leaseThreshold = new Date(now.getTime() - ARCHIVE_CLAIM_LEASE_MS);
  // Scheduled callers pass the lastAttemptAt they observed when selecting
  // due work: if another attempt has since run (success or failure), the
  // timestamp has moved and this claim must not re-attempt immediately,
  // bypassing bounded backoff. Event/manual callers omit it (immediate
  // retry is their documented semantics) but still respect the lease.
  const expected = options?.expectedLastAttemptAt
    ? Prisma.sql`AND last_attempt_at = ${options.expectedLastAttemptAt}`
    : Prisma.empty;
  const claimed = options?.allowLive
    ? await db.$executeRaw`
        UPDATE payment_links
        SET failure_code = ${token}, last_attempt_at = ${now}, hosted_url = NULL,
            status = CASE WHEN status = 'LIVE' THEN 'ARCHIVE_PENDING' ELSE status END
        WHERE id = ${linkId} AND school_id = ${schoolId} AND archived_at IS NULL
          AND status IN ('LIVE', 'ARCHIVE_PENDING')
          ${expected}
          AND (failure_code IS NULL
            OR NOT starts_with(failure_code, ${ARCHIVE_CLAIM_PREFIX})
            OR last_attempt_at <= ${leaseThreshold})`
    : await db.$executeRaw`
        UPDATE payment_links
        SET failure_code = ${token}, last_attempt_at = ${now}, hosted_url = NULL
        WHERE id = ${linkId} AND school_id = ${schoolId} AND archived_at IS NULL
          AND status IN ('ARCHIVE_PENDING', 'PAID')
          ${expected}
          AND (failure_code IS NULL
            OR NOT starts_with(failure_code, ${ARCHIVE_CLAIM_PREFIX})
            OR last_attempt_at <= ${leaseThreshold})`;
  return claimed === 1 ? token : null;
}

/**
 * Atomically complete archival for the lease holder. Must run inside the
 * caller's tenant transaction so the transition and audit commit together.
 * Returns false (writing nothing) for a stale/duplicate completion.
 */
export async function completeArchiveAttempt(
  db: PrismaClient,
  schoolId: string,
  link: { id: string; invoiceId: string; requestCode: string | null },
  token: string,
  audit: { userId: string | null; ipAddress?: string | null; metadata?: Record<string, unknown> },
): Promise<boolean> {
  const details = { archivedAt: new Date(), hostedUrl: null, failureCode: null, lastAttemptAt: new Date() };
  const archived = await db.paymentLink.updateMany({
    where: { id: link.id, schoolId, status: "ARCHIVE_PENDING", archivedAt: null, failureCode: token },
    data: { ...details, status: "ARCHIVED" },
  });
  // PAID links keep their PAID financial status and paidAt; only archivedAt
  // is stamped. Both predicates require archivedAt to remain null and the
  // caller to still hold the lease token.
  const paidArchived = archived.count
    ? { count: 0 }
    : await db.paymentLink.updateMany({
        where: { id: link.id, schoolId, status: "PAID", archivedAt: null, failureCode: token },
        data: details,
      });
  if (!archived.count && !paidArchived.count) return false;
  await db.auditLog.create({
    data: {
      schoolId,
      userId: audit.userId,
      action: "payment-link.archive",
      entityType: "payment_link",
      entityId: link.id,
      ...(audit.ipAddress !== undefined ? { ipAddress: audit.ipAddress } : {}),
      metadata: { invoiceId: link.invoiceId, requestCode: link.requestCode, ...audit.metadata },
    },
  });
  return true;
}

/**
 * Release a lease without recording a failed attempt (e.g. a read-only
 * provider verification that found the request still live). Conditional on
 * still holding the token; restores the pre-claim failure state so backoff
 * eligibility is unchanged.
 */
export async function releaseArchiveAttempt(
  db: PrismaClient,
  schoolId: string,
  linkId: string,
  token: string,
  restore: { failureCode: string | null; lastAttemptAt: Date },
): Promise<boolean> {
  const released = await db.paymentLink.updateMany({
    where: { id: linkId, schoolId, archivedAt: null, failureCode: token },
    data: { failureCode: restore.failureCode, lastAttemptAt: restore.lastAttemptAt },
  });
  return released.count === 1;
}

/**
 * Record a failed attempt for the lease holder only. A stale worker (lease
 * recovered, or archival already completed) writes nothing: no retry
 * increment, no failure stamp, no lastAttemptAt move.
 */
export async function failArchiveAttempt(
  db: PrismaClient,
  schoolId: string,
  linkId: string,
  token: string,
): Promise<boolean> {
  const failed = await db.paymentLink.updateMany({
    where: {
      id: linkId,
      schoolId,
      status: { in: ["ARCHIVE_PENDING", "PAID"] },
      archivedAt: null,
      failureCode: token,
    },
    data: {
      failureCode: ARCHIVE_FAILURE_CODE,
      retryCount: { increment: 1 },
      lastAttemptAt: new Date(),
    },
  });
  return failed.count === 1;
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
    expectedLastAttemptAt?: ReadonlyMap<string, Date>,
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
      // Exclusive lease claim (see claimArchiveAttempt): a concurrent
      // event-driven caller, sweeper run or manual retry that starts after
      // this claim cannot acquire the same attempt; it skips the link.
      const token = await withTenant(schoolId, (db) =>
        claimArchiveAttempt(db, schoolId, link.id, {
          expectedLastAttemptAt: expectedLastAttemptAt?.get(link.id),
        }),
      );
      if (!token) continue;
      try {
        const remote = await this.paystack.getPaymentRequest(link.requestCode);
        if (!remote.archived) {
          await this.paystack.archivePaymentRequest(link.requestCode);
        }
        await withTenant(schoolId, (db) =>
          completeArchiveAttempt(db, schoolId, link, token, { userId: null }),
        );
      } catch (error) {
        this.logger.error(`Payment-link archive failed for ${link.id}: ${String(error)}`);
        await withTenant(schoolId, (db) => failArchiveAttempt(db, schoolId, link.id, token));
      }
    }
  }
}
