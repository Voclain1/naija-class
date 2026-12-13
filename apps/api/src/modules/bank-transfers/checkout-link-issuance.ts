import { createHash, randomBytes } from "node:crypto";

import type { PrismaClient } from "@school-kit/db";
import { ConflictError, NotFoundError, parseDisabledFeatures, parseFeatureSwitches, resolveFeature } from "@school-kit/types";

import { portalBaseUrl } from "../../common/portal-url.js";
import { parentSiteUrl } from "../../common/school-site-url.js";
import { completeDestination } from "./bank-transfer-destination.js";
import { SCHOOL_TRANSFER_SELECT } from "./bank-transfer-availability.js";
import { installmentOutstanding } from "../payments/installment-progress.js";

export function hashCheckoutToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Call inside the originating tenant transaction. The secret leaves this function once. */
export async function issueCheckoutLink(
  db: PrismaClient,
  scope: {
    schoolId: string;
    invoiceId: string;
    installmentId: string | null;
    userId: string;
    ipAddress: string | null;
    validityMs: number;
    expectedAmount?: number;
  },
) {
  const { schoolId, invoiceId, installmentId, userId, ipAddress, validityMs } = scope;
  await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${invoiceId} FOR UPDATE`;
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, schoolId },
    select: { studentId: true, status: true, totalDue: true, totalPaid: true },
  });
  if (!invoice) throw new NotFoundError("Invoice not found.");
  if (["DRAFT", "CANCELLED", "REFUNDED"].includes(invoice.status)) {
    throw new ConflictError("INVOICE_NOT_PAYABLE", "This invoice cannot accept payment.");
  }
  const remaining = invoice.totalDue - invoice.totalPaid;
  if (invoice.status === "PAID" || remaining <= 0) {
    throw new ConflictError("INVOICE_ALREADY_PAID", "This invoice is already fully paid.");
  }
  const target = installmentId
    ? await installmentOutstanding(db, schoolId, invoiceId, installmentId, invoice.totalPaid)
    : remaining;
  if (target === null) throw new NotFoundError("Instalment not found.");
  const amount = Math.min(remaining, target);
  if (amount <= 0) throw new ConflictError("INVOICE_ALREADY_PAID", "This instalment is already fully paid.");

  if (scope.expectedAmount !== undefined && amount !== scope.expectedAmount) {
    throw new ConflictError("CHECKOUT_BALANCE_CHANGED", "The outstanding balance changed.");
  }

  const school = await db.school.findUniqueOrThrow({
    where: { id: schoolId }, select: { slug: true, name: true },
  });
  const token = `${schoolId}.${randomBytes(32).toString("base64url")}`;
  const created = await db.publicPaymentLink.create({
    data: {
      schoolId, invoiceId, installmentId, studentId: invoice.studentId,
      tokenHash: hashCheckoutToken(token), createdBy: userId, expiresAt: new Date(Date.now() + validityMs),
    },
    select: { id: true, createdAt: true, expiresAt: true },
  });
  await db.auditLog.create({
    data: {
      schoolId, userId, action: "public-payment-link.create",
      entityType: "public_payment_link", entityId: created.id, ipAddress,
      metadata: { invoiceId, installmentId, expiresAt: created.expiresAt.toISOString() },
    },
  });
  return { ...created, token, url: parentSiteUrl(school.slug, `/pay/${token}`), amount, schoolName: school.name, studentId: invoice.studentId };
}

/** Reminder capabilities are shorter lived and are created only at dispatch. */
export const REMINDER_CHECKOUT_VALIDITY_MS = 72 * 60 * 60_000;

/** Use fresh school settings and the same platform kill switch as transfer checkout. */
export async function hasCheckoutMethod(db: PrismaClient, schoolId: string): Promise<boolean> {
  const school = await db.school.findUnique({
    where: { id: schoolId },
    select: { ...SCHOOL_TRANSFER_SELECT, status: true, suspendedAt: true, deletionStartedAt: true, paystackPaymentsEnabled: true, paystackSubaccountCode: true },
  });
  if (!school || school.status !== "ACTIVE" || school.suspendedAt || school.deletionStartedAt) return false;
  const disabled = parseDisabledFeatures(process.env.FEATURES_DISABLED);
  return (!!process.env.PAYSTACK_SECRET_KEY?.trim() && school.paystackPaymentsEnabled && !!school.paystackSubaccountCode) ||
    (school.directBankTransferEnabled && !!completeDestination(school) && resolveFeature({
      platformDisabled: disabled.all || disabled.keys.has("direct-bank-transfer"),
      schoolValue: parseFeatureSwitches(school.featureSwitches)["direct-bank-transfer"],
    }));
}

export function checkoutButtonBase(): string {
  return `${portalBaseUrl().replace(/\/$/, "")}/pay/`;
}

export function isCheckoutToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$/i.test(value);
}
