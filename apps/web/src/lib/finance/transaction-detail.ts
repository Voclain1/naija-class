import type { CollectionTransactionType } from "@school-kit/types";

export interface TransactionSelection { type: CollectionTransactionType; id: string }

const TYPES: CollectionTransactionType[] = ["WALLET_TOPUP", "PAYMENT", "BANK_CLAIM", "REFUND", "INBOUND_CREDIT"];

/** Deep-link value for ?txn=TYPE:id on the transactions page. */
export function txnParam(selection: TransactionSelection): string {
  return `${selection.type}:${selection.id}`;
}

export function parseTxnParam(value: string | null | undefined): TransactionSelection | null {
  if (!value) return null;
  const [type, ...rest] = value.split(":");
  const id = rest.join(":");
  if (!type || !id || !(TYPES as string[]).includes(type)) return null;
  return { type: type as CollectionTransactionType, id };
}

/** Previous/next selection within the visible rows; null at the ends. */
export function adjacentSelection(rows: TransactionSelection[], current: TransactionSelection, delta: 1 | -1): TransactionSelection | null {
  const index = rows.findIndex((r) => r.type === current.type && r.id === current.id);
  if (index < 0) return null;
  return rows[index + delta] ?? null;
}
