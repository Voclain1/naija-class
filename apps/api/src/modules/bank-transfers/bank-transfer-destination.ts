import { createHash, randomBytes } from "node:crypto";

import { NUBAN_PATTERN, type BankTransferDestinationDto } from "@school-kit/types";

// Helpers shared by the Direct Bank Transfer services and the manual-payment
// duplicate guard. Pure, no I/O.

/** A bank's transaction id compared the way a person would: no case, no spaces. */
export function normalizeBankTransactionId(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

export interface SchoolBankColumns {
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
}

/** The destination, or null unless ALL three parts are present and the number is a valid NUBAN. */
export function completeDestination(school: SchoolBankColumns): BankTransferDestinationDto | null {
  const bankName = school.bankName?.trim();
  const accountName = school.bankAccountName?.trim();
  const accountNumber = school.bankAccountNumber?.trim();
  if (!bankName || !accountName || !accountNumber || !NUBAN_PATTERN.test(accountNumber)) return null;
  return { bankName, accountName, accountNumber };
}

/** Changes whenever any part of the destination changes; stored on each checkout. */
export function destinationFingerprint(d: BankTransferDestinationDto): string {
  return createHash("sha256")
    .update(`${d.bankName.toLowerCase()}|${d.accountName.toLowerCase()}|${d.accountNumber}`)
    .digest("hex");
}

// 8 characters from an alphabet without 0/O/1/I/L, so a parent can read it out.
const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newReferenceCode(): string {
  const bytes = randomBytes(8);
  let out = "SK-";
  for (const b of bytes) out += REF_ALPHABET[b % REF_ALPHABET.length];
  return out;
}

/** Stable hash of a submission's content, to tell a retry from a reused key. */
export function submissionHash(parts: {
  checkoutId: string;
  amountKobo: number;
  payerName: string;
  transferredAt: string;
  bankReference: string | null;
  proofSha256: string | null;
  resubmissionOf: string | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        parts.checkoutId,
        parts.amountKobo,
        parts.payerName,
        new Date(parts.transferredAt).toISOString(),
        parts.bankReference,
        parts.proofSha256,
        parts.resubmissionOf,
      ]),
    )
    .digest("hex");
}

export type IdentifierKind = "BANK_REFERENCE" | "WEAK_REFERENCE" | "NONE";

/**
 * Can this text prove a credit is unique? Only a SPECIFIC bank reference can:
 * at least 8 characters of which at least 4 are digits (a NIP / session id).
 * "TRANSFER", "school fees" or "FIRSTBANK" repeat across unrelated credits, so
 * they are kept as a note but are neither unique nor a duplicate signal.
 * (docs/direct-bank-transfer-api.md §14)
 */
export function classifyIdentifier(raw: string | null | undefined): { kind: IdentifierKind; norm: string | null } {
  const text = raw?.trim();
  if (!text) return { kind: "NONE", norm: null };
  const norm = normalizeBankTransactionId(text);
  const digits = (norm.match(/\d/g) ?? []).length;
  return norm.length >= 8 && digits >= 4 ? { kind: "BANK_REFERENCE", norm } : { kind: "WEAK_REFERENCE", norm: null };
}
