import type { Prisma } from "@school-kit/db";

import { archiveRetryDelayMs } from "./payment-link-invalidation.service.js";

/**
 * PR #605 D-M06 — one-off marking pass for historical (pre-#565) LIVE
 * payment links on CANCELLED invoices.
 *
 * The C7 archive sweeper only retries links already ARCHIVE_PENDING. A link
 * created before cancel-time invalidation existed can still be LIVE on a
 * cancelled invoice: SchoolKit must never present it, and the provider
 * request must be archived. This pass is the operator-run bridge: it marks
 * exactly the Q17 population (LIVE links whose invoice is CANCELLED, one
 * school per invocation) ARCHIVE_PENDING so the existing sweeper archives
 * them at the provider. It makes no provider call itself.
 *
 * Safety properties:
 * - Dry-run is the default at the CLI layer; `planStalePaymentLinkMarking`
 *   is read-only and lists exactly the eligible rows.
 * - Apply re-reads eligibility inside the caller's tenant transaction and
 *   claims each link with the conditional update
 *   `{ id, schoolId, status: "LIVE" }`, so a re-run marks 0 rows and a link
 *   concurrently paid/archived is never overwritten.
 * - `invalidatedAt` is stamped (COALESCE, never moved later) so a verified
 *   provider payment arriving after marking is recorded unapplied
 *   (PAYMENT_LINK_INVALIDATED / CLOSED_INVOICE) and stays reconcilable —
 *   marking never destroys the ability to account for late money.
 * - One `payment-link.marked-for-archive` audit row per marked link,
 *   attributed to the authorised operator. No audit row is written for a
 *   link the conditional update did not claim.
 * - Tenant-scoped throughout: every query carries `schoolId`, and the
 *   caller runs inside `withTenant(schoolId)` so RLS also applies.
 */

export interface StalePaymentLinkCandidate {
  linkId: string;
  invoiceId: string;
  invoiceSequence: number;
  invoiceArchivedAt: string | null;
  requestCode: string | null;
  amountKobo: number;
  expiresAt: string | null;
  linkCreatedAt: string;
}

export interface StalePaymentLinkMarkingPlan {
  schoolId: string;
  schoolSlug: string | null;
  /** Exactly the Q17 population for this school. */
  eligibleCount: number;
  candidates: StalePaymentLinkCandidate[];
}

export interface StalePaymentLinkMarkingResult {
  schoolId: string;
  eligibleCount: number;
  markedCount: number;
  markedLinkIds: string[];
  /** Eligible at plan time but no longer LIVE when claimed (race / re-run). */
  skippedLinkIds: string[];
}

async function eligibleLinks(db: Prisma.TransactionClient, schoolId: string) {
  return db.paymentLink.findMany({
    where: {
      schoolId,
      status: "LIVE",
      invoice: { schoolId, status: "CANCELLED" },
    },
    select: {
      id: true,
      invoiceId: true,
      requestCode: true,
      amount: true,
      expiresAt: true,
      createdAt: true,
      retryCount: true,
      invoice: { select: { sequence: true, archivedAt: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

/** Read-only Q17 inventory for one school. Changes nothing. */
export async function planStalePaymentLinkMarking(
  db: Prisma.TransactionClient,
  schoolId: string,
): Promise<StalePaymentLinkMarkingPlan> {
  const [school, links] = await Promise.all([
    db.school.findUnique({ where: { id: schoolId }, select: { slug: true } }),
    eligibleLinks(db, schoolId),
  ]);
  return {
    schoolId,
    schoolSlug: school?.slug ?? null,
    eligibleCount: links.length,
    candidates: links.map((link) => ({
      linkId: link.id,
      invoiceId: link.invoiceId,
      invoiceSequence: link.invoice.sequence,
      invoiceArchivedAt: link.invoice.archivedAt?.toISOString() ?? null,
      requestCode: link.requestCode,
      amountKobo: link.amount,
      expiresAt: link.expiresAt?.toISOString() ?? null,
      linkCreatedAt: link.createdAt.toISOString(),
    })),
  };
}

/**
 * Mark every currently-eligible link ARCHIVE_PENDING. Must run inside the
 * tenant transaction (`withTenant`); eligibility is re-read here, never
 * trusted from an earlier dry-run, so applying a stale plan cannot mark a
 * link whose invoice was restored or whose status moved on.
 */
export async function applyStalePaymentLinkMarking(
  db: Prisma.TransactionClient,
  schoolId: string,
  actorUserId: string,
  now: Date = new Date(),
): Promise<StalePaymentLinkMarkingResult> {
  if (!actorUserId) throw new Error("The marking pass requires an authorised operator actor.");
  const links = await eligibleLinks(db, schoolId);
  const markedLinkIds: string[] = [];
  const skippedLinkIds: string[] = [];

  for (const link of links) {
    // Stamp the invalidation cutoff first (never move an existing one
    // later): a provider payment verified after this instant is recorded
    // unapplied instead of allocated to the cancelled invoice.
    await db.$executeRaw`UPDATE payment_links SET invalidated_at = COALESCE(invalidated_at, ${now})
      WHERE id = ${link.id} AND school_id = ${schoolId} AND status = 'LIVE'`;
    const claimed = await db.paymentLink.updateMany({
      where: { id: link.id, schoolId, status: "LIVE" },
      data: {
        status: "ARCHIVE_PENDING",
        hostedUrl: null,
        failureCode: null,
        // Backdate by the current backoff so the next sweeper run is
        // immediately eligible instead of waiting out a fresh delay.
        lastAttemptAt: new Date(now.getTime() - archiveRetryDelayMs(link.retryCount)),
      },
    });
    if (claimed.count !== 1) {
      skippedLinkIds.push(link.id);
      continue;
    }
    await db.auditLog.create({
      data: {
        schoolId,
        userId: actorUserId,
        action: "payment-link.marked-for-archive",
        entityType: "payment_link",
        entityId: link.id,
        metadata: {
          invoiceId: link.invoiceId,
          requestCode: link.requestCode,
          reason: "historical-cancelled-invoice",
          source: "operator-marking-pass",
        },
      },
    });
    markedLinkIds.push(link.id);
  }

  return {
    schoolId,
    eligibleCount: links.length,
    markedCount: markedLinkIds.length,
    markedLinkIds,
    skippedLinkIds,
  };
}
