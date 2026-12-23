import type { PaymentReceiptStateDto, ReceiptStatus } from "@school-kit/types";
import { Prisma } from "@school-kit/db";

// Receipt reliability (issue #581, docs/direct-bank-transfer-api.md §15).
//
// A confirmed payment always gets a receipt, automatically and idempotently. A
// failure to produce one NEVER touches the money: it is recorded as an attempt on
// the payment, retried by a durable job, and shown on every surface as a status.

/** Automatic attempts before a receipt is reported FAILED and waits for staff. */
export const RECEIPT_MAX_AUTO_ATTEMPTS = 8;
/** Only payments this recent are retried automatically; older ones are retried by hand. */
export const RECEIPT_AUTO_RETRY_WINDOW_DAYS = 14;

export type ReceiptErrorClass = "STORAGE" | "DATA" | "OTHER";

/** Thrown by the receipt writer with the stage that failed, so the class is known, not guessed. */
export class ReceiptFailure extends Error {
  constructor(
    readonly errorClass: ReceiptErrorClass,
    cause: unknown,
  ) {
    super(`receipt ${errorClass.toLowerCase()} failure`, { cause });
    this.name = "ReceiptFailure";
  }
}

export function classifyReceiptError(err: unknown): ReceiptErrorClass {
  if (err instanceof ReceiptFailure) return err.errorClass;
  if (err instanceof Prisma.PrismaClientKnownRequestError) return "DATA";
  return "OTHER";
}

/** Seconds to wait after the Nth failed automatic attempt: 1, 2, 4 … capped at 60 minutes. */
export function receiptBackoffMs(attempts: number): number {
  return Math.min(60, 2 ** Math.max(0, attempts - 1)) * 60_000;
}

export interface ReceiptStateRow {
  status: string;
  purpose?: string | null;
  amount: number;
  allocatedKobo?: number | null;
  receiptNumber: string | null;
  receiptUrl: string | null;
  receiptAttempts?: number | null;
  receiptLastErrorClass?: string | null;
}

/** The one place that says what a payment's receipt status is. */
export function deriveReceiptState(row: ReceiptStateRow): PaymentReceiptStateDto {
  const attempts = row.receiptAttempts ?? 0;
  const base = { receiptNumber: row.receiptNumber, receiptAttempts: attempts, receiptLastErrorClass: row.receiptLastErrorClass ?? null };
  let receiptStatus: ReceiptStatus;
  if (row.status === "REVERSED") receiptStatus = "VOID";
  else if (row.status !== "SUCCESS") receiptStatus = "NOT_APPLICABLE";
  // A wallet top-up has no invoice receipt by design (email + ledger are
  // the acknowledgement) — NOT_APPLICABLE, never UNAPPLIED awaiting review.
  else if (row.purpose === "WALLET") receiptStatus = "NOT_APPLICABLE";
  else if ((row.allocatedKobo ?? row.amount) === 0) receiptStatus = "UNAPPLIED";
  else if (row.receiptNumber && row.receiptUrl) receiptStatus = "ISSUED";
  else if (attempts >= RECEIPT_MAX_AUTO_ATTEMPTS) receiptStatus = "FAILED";
  else receiptStatus = "PENDING";
  return { receiptStatus, ...base };
}
