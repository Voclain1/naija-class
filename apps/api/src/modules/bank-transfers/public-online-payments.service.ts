import { randomUUID } from "node:crypto";

import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ConflictError, GoneError, NotFoundError,
  type PublicOnlinePaymentDto, type StartPublicOnlinePaymentInput,
} from "@school-kit/types";

import { PaystackService } from "../../common/paystack/paystack.service.js";
import { parentSiteUrl } from "../../common/school-site-url.js";
import { portalBaseUrl } from "../../common/portal-url.js";
import { installmentOutstanding } from "../payments/installment-progress.js";
import { assertNoPaystackInFlight, PAYSTACK_IN_FLIGHT_WINDOW_MS, PaymentsService } from "../payments/payments.service.js";
import { ReceiptPdfService } from "../payments/receipt-pdf.service.js";
import { settlementForInvoice } from "./settlement-routing.js";

export interface PublicOnlineScope {
  id: string;
  schoolId: string;
  invoiceId: string;
  installmentId: string | null;
  studentId: string;
}

const paymentSelect = {
  id: true, status: true, amount: true, allocatedKobo: true, installmentId: true,
  createdAt: true, paystackReference: true, publicCheckoutUrl: true, publicCheckoutSubaccount: true, receiptNumber: true, receiptUrl: true,
} as const;

function toDto(payment: {
  id: string; status: PublicOnlinePaymentDto["status"]; amount: number;
  allocatedKobo: number | null; publicCheckoutUrl: string | null;
  receiptNumber: string | null; receiptUrl: string | null;
}): PublicOnlinePaymentDto {
  return {
    attemptId: payment.id,
    status: payment.status,
    authorizationUrl: payment.status === "PENDING" ? payment.publicCheckoutUrl : null,
    amountKobo: payment.amount,
    allocatedKobo: payment.allocatedKobo,
    receiptAvailable: payment.status === "SUCCESS" && (payment.allocatedKobo ?? 0) > 0 && !!payment.receiptNumber && !!payment.receiptUrl,
  };
}

export function verifiedPaystackCheckoutUrl(value: string): string {
  const url = new URL(value);
  if (url.origin !== "https://checkout.paystack.com" || url.username || url.password || url.pathname === "/") {
    throw new Error("Paystack returned an invalid checkout location.");
  }
  return url.toString();
}

@Injectable()
export class PublicOnlinePaymentsService {
  constructor(
    private readonly paystack: PaystackService,
    private readonly payments: PaymentsService,
    private readonly receipts: ReceiptPdfService,
  ) {}

  available(school: {
    status: string; suspendedAt: Date | null; deletionStartedAt: Date | null;
    paystackPaymentsEnabled: boolean; paystackSubaccountCode: string | null;
  }): boolean {
    return school.status === "ACTIVE" && !school.suspendedAt && !school.deletionStartedAt &&
      this.paystack.isConfigured() && school.paystackPaymentsEnabled && !!school.paystackSubaccountCode;
  }

  /** Section-routed availability: the invoice's section account decides. */
  routedAvailable(
    school: { status: string; suspendedAt: Date | null; deletionStartedAt: Date | null },
    routed: { enabled: boolean; subaccountCode: string | null },
  ): boolean {
    return school.status === "ACTIVE" && !school.suspendedAt && !school.deletionStartedAt &&
      this.paystack.isConfigured() && routed.enabled && !!routed.subaccountCode;
  }

  async start(scope: PublicOnlineScope, input: StartPublicOnlinePaymentInput): Promise<PublicOnlinePaymentDto> {
    const { schoolId, invoiceId, studentId } = scope;
    if (scope.installmentId && input.installmentId && scope.installmentId !== input.installmentId) {
      throw new NotFoundError("Instalment not found.");
    }
    const installmentId = scope.installmentId ?? input.installmentId ?? null;
    const key = `checkout:${scope.id}:${input.requestId}`;
    const reservation = await withTenant(schoolId, async (db) => {
      await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${schoolId} AND id = ${invoiceId} FOR UPDATE`;
      await db.$queryRaw`SELECT id FROM public_payment_links WHERE school_id = ${schoolId} AND id = ${scope.id} FOR UPDATE`;
      const link = await db.publicPaymentLink.findFirst({ where: { schoolId, id: scope.id, invoiceId, studentId } });
      if (!link) throw new NotFoundError("Payment link not found.");
      if (link.revokedAt || link.expiresAt <= new Date()) throw new GoneError("PAYMENT_LINK_EXPIRED", "This payment link is no longer valid.");
      const school = await db.school.findUniqueOrThrow({
        where: { id: schoolId }, select: { slug: true, status: true, suspendedAt: true, deletionStartedAt: true },
      });
      const routed = (await settlementForInvoice(db, schoolId, invoiceId)).paystack;
      if (!this.routedAvailable(school, routed) || !routed.subaccountCode) {
        throw new ConflictError("PAYSTACK_NOT_ENABLED", "Online payment is unavailable for this school.");
      }
      const canonicalReturn = `${portalBaseUrl().replace(/\/$/, "")}/pay/return`;
      const schoolReturn = parentSiteUrl(school.slug, "/pay/return");
      const callbackUrl = [canonicalReturn, schoolReturn].find((url) => new URL(url).origin === (input.returnOrigin ?? new URL(canonicalReturn).origin));
      if (!callbackUrl) throw new ConflictError("CHECKOUT_RETURN_ORIGIN", "Open checkout on a SchoolKit payment address.");
      const invoice = await db.invoice.findFirst({
        where: { schoolId, id: invoiceId, studentId },
        select: { status: true, totalDue: true, totalPaid: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");
      const existing = await db.payment.findFirst({
        where: { schoolId, publicCheckoutLinkId: scope.id, invoiceId, idempotencyKey: key, method: "PAYSTACK" },
        select: paymentSelect,
      });
      if (existing && (existing.installmentId !== installmentId || (input.amountKobo !== undefined && input.amountKobo !== existing.amount))) {
        throw new ConflictError("IDEMPOTENCY_CONFLICT", "This request was already used for a different payment.");
      }
      if (existing && existing.status !== "PENDING") return { payment: existing, subaccount: null };
      const invoiceBalance = invoice.totalDue - invoice.totalPaid;
      if (!["ISSUED", "PARTIALLY_PAID", "OVERDUE"].includes(invoice.status) || invoiceBalance <= 0) {
        throw new ConflictError("INVOICE_NOT_PAYABLE", "This invoice cannot accept payment.");
      }
      const target = installmentId
        ? await installmentOutstanding(db, schoolId, invoiceId, installmentId, invoice.totalPaid)
        : invoiceBalance;
      if (target === null) throw new NotFoundError("Instalment not found.");
      const max = Math.min(invoiceBalance, target);
      const amount = existing?.amount ?? input.amountKobo ?? max;
      if (amount <= 0 || amount > max) {
        throw new ConflictError("PAYMENT_WOULD_EXCEED_BALANCE", "The payment exceeds the current payable balance.");
      }
      if (existing) {
        if (existing.publicCheckoutSubaccount !== routed.subaccountCode) {
          throw new ConflictError("PAYMENT_ROUTING_CHANGED", "The school's payment account changed. Ask the school before continuing.");
        }
        const fresh = Date.now() - existing.createdAt.getTime() < PAYSTACK_IN_FLIGHT_WINDOW_MS;
        return { payment: { ...existing, publicCheckoutUrl: fresh ? existing.publicCheckoutUrl : null }, subaccount: null };
      }
      await assertNoPaystackInFlight(db, invoiceId);

      const id = randomUUID();
      const payment = await db.payment.create({
        data: {
          id, schoolId, invoiceId, studentId, installmentId, amount, method: "PAYSTACK", status: "PENDING",
          paystackReference: `PSK-${schoolId}-${id}`, idempotencyKey: key, publicCheckoutLinkId: scope.id,
          publicCheckoutSubaccount: routed.subaccountCode,
        },
        select: paymentSelect,
      });
      await db.auditLog.create({
        data: {
          schoolId, action: "payment.public-checkout-start", entityType: "payment",
          entityId: id, metadata: { linkId: scope.id, invoiceId, installmentId, amount },
        },
      });
      return { payment, subaccount: routed.subaccountCode, callbackUrl };
    });
    const { payment, subaccount } = reservation;
    if (!subaccount || !payment.paystackReference) return toDto(payment);

    // Persist the reference first. If the response is lost, leave the attempt
    // pending. Replays never make a second initiation call.
    let url: string;
    try {
      const result = await this.paystack.initializeTransaction({
        amount: payment.amount,
        email: `checkout-${payment.id}@schoolkit.ng`,
        reference: payment.paystackReference,
        subaccount,
        callbackUrl: reservation.callbackUrl,
      });
      if (result.reference !== payment.paystackReference) return toDto(payment);
      url = verifiedPaystackCheckoutUrl(result.authorization_url);
    } catch {
      return toDto(payment);
    }
    await withTenant(schoolId, (db) =>
      db.payment.updateMany({
        where: { schoolId, id: payment.id, publicCheckoutLinkId: scope.id, status: "PENDING" },
        data: { publicCheckoutUrl: url },
      }),
    );
    // Re-enter through the idempotent reservation branch to check current
    // eligibility before returning the stored redirect. This cannot submit again.
    return this.start(scope, input);
  }

  async verify(scope: PublicOnlineScope, id: string): Promise<PublicOnlinePaymentDto> {
    const payment = await this.find(scope, id);
    if ((payment.status === "PENDING" || payment.status === "FAILED") && payment.paystackReference) {
      await this.payments.verifyAndApply(scope.schoolId, payment.paystackReference);
    }
    return toDto({ ...await this.find(scope, id), publicCheckoutUrl: null });
  }

  async receipt(scope: PublicOnlineScope, id: string) {
    const payment = await this.find(scope, id);
    if (payment.status !== "SUCCESS" || (payment.allocatedKobo ?? 0) <= 0) throw new NotFoundError("Receipt not found.");
    return this.receipts.render(scope.schoolId, payment.id, { studentId: scope.studentId });
  }

  private async assertLive(scope: PublicOnlineScope) {
    const link = await withTenant(scope.schoolId, (db) => db.publicPaymentLink.findFirst({
      where: { schoolId: scope.schoolId, id: scope.id },
      select: { revokedAt: true, expiresAt: true },
    }));
    if (!link || link.revokedAt || link.expiresAt <= new Date()) throw new GoneError("PAYMENT_LINK_EXPIRED", "This payment link is no longer valid.");
  }

  private async find(scope: PublicOnlineScope, id: string) {
    await this.assertLive(scope);
    const payment = await withTenant(scope.schoolId, (db) => db.payment.findFirst({
      where: {
        id, schoolId: scope.schoolId, publicCheckoutLinkId: scope.id,
        invoiceId: scope.invoiceId, studentId: scope.studentId, method: "PAYSTACK",
      },
      select: paymentSelect,
    }));
    if (!payment) throw new NotFoundError("Payment not found.");
    return payment;
  }
}
