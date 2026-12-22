import type { PrismaClient } from "@school-kit/db";

/**
 * What has been allocated to an invoice: SUCCESS payments (older payments
 * predate a distinct allocation and contribute their gross amount) plus
 * student-credit APPLY entries (docs/modules/student-credit.md).
 *
 * Credit entries are signed: APPLY is negative, its REVERSE_APPLY is the
 * positive opposite, so the credit contribution is -SUM(amount_kobo) over
 * both kinds for this invoice. With no credit entries (the feature is off
 * by default and no school has any until it is switched on) this is exactly
 * the pre-credit total. GRANT entries deliberately do NOT count here: a
 * grant moves unapplied payment funds into a student's credit balance, and
 * that money reaches an invoice only when an APPLY entry lands on it.
 */
export async function invoiceAllocatedTotal(db: PrismaClient, schoolId: string, invoiceId: string, through?: Date): Promise<number> {
  const [result] = await db.$queryRaw<{ total: bigint }[]>`
    SELECT (
      COALESCE((
        SELECT SUM(COALESCE(allocated_kobo, amount)) FROM payments
        WHERE school_id = ${schoolId} AND invoice_id = ${invoiceId} AND status = 'SUCCESS'
          AND (${through ?? null}::timestamp IS NULL OR created_at <= ${through ?? null})
      ), 0)
      - COALESCE((
        SELECT SUM(amount_kobo) FROM student_credit_entries
        WHERE school_id = ${schoolId} AND target_invoice_id = ${invoiceId}
          AND kind IN ('APPLY', 'REVERSE_APPLY')
          AND (${through ?? null}::timestamp IS NULL OR created_at <= ${through ?? null})
      ), 0)
    ) AS total`;
  return Number(result?.total ?? 0n);
}
