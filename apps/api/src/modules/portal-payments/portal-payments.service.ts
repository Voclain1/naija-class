import { randomUUID } from "node:crypto";

import { Injectable, Optional } from "@nestjs/common";

import { installmentOutstanding } from "../payments/installment-progress.js";
import { withGuardian, withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type PaymentDto,
  type PaystackInitResponseDto,
  type PortalPaymentDto,
  type PortalPayReturnTo,
} from "@school-kit/types";

import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import { portalBaseUrl } from "../../common/portal-url";
import { parentSiteUrl } from "../../common/school-site-url.js";
import { assertNoPaystackInFlight, GUARDIAN_CHECKOUT_KEY_PREFIX, PAYSTACK_IN_FLIGHT_WINDOW_MS, parsePaystackReference, PaymentsService } from "../payments/payments.service.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { settlementForInvoice, settlementForStudent } from "../bank-transfers/settlement-routing.js";

interface RequestContext {
  ipAddress: string | null;
}

const AUDIT_INIT = "payment.guardian-init";



// PaymentDto is a structural superset of PortalPaymentDto (schoolId,
// recordedBy, paystackReference, reference, receiptNumber/receiptUrl
// dropped — see PortalPaymentDto's own header comment for why). Same
// enum types (PaymentMethod/PaymentStatus) on both sides, so no casts
// needed, just field selection.
function toPortalPaymentDto(dto: PaymentDto): PortalPaymentDto {
  return {
    id: dto.id,
    invoiceId: dto.invoiceId,
    purpose: dto.purpose,
    ...(dto.creditGrantedKobo !== undefined ? { creditGrantedKobo: dto.creditGrantedKobo } : {}),
    studentId: dto.studentId,
    amount: dto.amount,
    installmentId: dto.installmentId,
    receiptStatus: dto.receiptStatus,
    allocatedKobo: dto.allocatedKobo,
    unappliedKobo: dto.unappliedKobo,
    method: dto.method,
    status: dto.status,
    paidAt: dto.paidAt,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

@Injectable()
export class PortalPaymentsService {
  constructor(
    private readonly paystack: PaystackService,
    private readonly paymentsService: PaymentsService,
    // Wallet top-up switch check. Optional for direct-construction specs;
    // absent = wallet closed (fail closed on a money path).
    @Optional() private readonly features?: FeatureSwitchesService,
  ) {}

  // POST /portal/students/:id/invoices/:invoiceId/pay
  //
  // No amount in the request — the server always charges the exact
  // outstanding balance (totalDue - totalPaid), computed here, never
  // accepted from the client. Deliberately narrower than the staff-facing
  // PaymentsService.initPaystack, which accepts a caller-supplied amount
  // for legitimate partial/installment payments — a guardian self-service
  // "pay what I owe" flow doesn't need that, and computing it server-side
  // makes "you can only pay the real balance" a server-enforced invariant
  // rather than just a UI default. See this slice's plan-first §4.
  async initiate(
    guardianCtx: GuardianAuthContext,
    studentId: string,
    invoiceId: string,
    reqCtx: RequestContext,
    returnTo: PortalPayReturnTo = "portal",
    installmentId?: string,
    requestId?: string,
  ): Promise<PaystackInitResponseDto> {
    const stableRequestId = requestId ?? randomUUID();
    const key = `${GUARDIAN_CHECKOUT_KEY_PREFIX}${guardianCtx.guardianId}:${stableRequestId}`;
    const reservation = await withTenant(
      guardianCtx.schoolId,
      (db) =>
        withGuardian(guardianCtx.guardianId, studentId, db, async (db2) => {
          await db2.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
          await db2.$queryRaw`SELECT id FROM invoices WHERE school_id = ${guardianCtx.schoolId} AND id = ${invoiceId} AND student_id = ${studentId} FOR UPDATE`;
          const invoice = await db2.invoice.findUnique({
            where: { id: invoiceId },
            select: { id: true, studentId: true, status: true, totalDue: true, totalPaid: true },
          });
          // withGuardian already proved this guardian can see `studentId`
          // — it says nothing about whether `invoiceId` actually belongs
          // to that student, which is a separate check.
          if (!invoice || invoice.studentId !== studentId) {
            throw new NotFoundError("Invoice not found.");
          }
          const existing = await db2.payment.findFirst({
            where: { schoolId: guardianCtx.schoolId, idempotencyKey: key },
            select: { id: true, invoiceId: true, studentId: true, installmentId: true, amount: true, status: true,
              paystackReference: true, publicCheckoutUrl: true, publicCheckoutSubaccount: true, createdAt: true, paystackData: true },
          });
          if (existing) {
            if (existing.invoiceId !== invoiceId || existing.studentId !== studentId ||
                existing.installmentId !== (installmentId ?? null) ||
                (existing.status === "PENDING" && JSON.stringify(existing.paystackData) !== JSON.stringify({ guardianCheckoutReturnTo: returnTo }))) {
              throw new ConflictError("IDEMPOTENCY_CONFLICT", "This request belongs to a different payment target.");
            }
            if (existing.status !== "PENDING") {
              throw new ConflictError("GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", {
                paymentId: existing.id, reference: existing.paystackReference,
              });
            }
          }

          if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
            throw new ConflictError(
              "INVOICE_NOT_PAYABLE",
              `Invoice cannot accept payments in status ${invoice.status}.`,
            );
          }

          // Paystack subaccount routing (compressed plan-first, 2026-07-31) —
          // same server-side gate as the staff-facing PaymentsService.initPaystack.
          // A manual-only school (the default) must reject this at the API
          // layer, not just hide the "Pay with Paystack" button in the portal.
          const school = await db2.school.findUnique({
            where: { id: guardianCtx.schoolId },
            select: { slug: true },
          });
          const routed = (await settlementForInvoice(db2, guardianCtx.schoolId, invoiceId)).paystack;
          if (!school || !routed.enabled || !routed.subaccountCode) {
            throw new ConflictError(
              "PAYSTACK_NOT_ENABLED",
              "Paystack payments are not enabled for this school. Please pay by cash, POS, or bank transfer instead.",
            );
          }

          const invoiceBalance = invoice.totalDue - invoice.totalPaid;
          const targetBalance = installmentId
            ? await installmentOutstanding(db2, guardianCtx.schoolId, invoiceId, installmentId, invoice.totalPaid)
            : invoiceBalance;
          if (targetBalance === null) throw new NotFoundError("Instalment not found.");
          const remaining = Math.min(invoiceBalance, targetBalance);
          if (remaining <= 0) {
            throw new ConflictError("INVOICE_ALREADY_PAID", "This invoice is already fully paid.");
          }

          if (existing) {
            const reusable = existing.status === "PENDING" && existing.amount === remaining &&
              existing.publicCheckoutSubaccount === routed.subaccountCode &&
              Date.now() - existing.createdAt.getTime() < PAYSTACK_IN_FLIGHT_WINDOW_MS;
            if (reusable && existing.publicCheckoutUrl && existing.paystackReference) {
              return { kind: "REPLAY" as const, paymentId: existing.id, reference: existing.paystackReference,
                authorizationUrl: existing.publicCheckoutUrl };
            }
            throw new ConflictError("GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", {
              paymentId: existing.id, reference: existing.paystackReference,
            });
          }

          // One live checkout per invoice, shared with the staff path
          // (assertNoPaystackInFlight's own comment).
          await assertNoPaystackInFlight(db2, invoiceId);

          // Customer email: the CALLING guardian's own, not the invoice's
          // primary guardian (unlike the staff flow's fallback lookup) —
          // Paystack sends its own receipt there, and the guardian paying
          // isn't necessarily the primary one.
          const guardian = await db2.guardian.findUnique({
            where: { id: guardianCtx.guardianId },
            select: { email: true },
          });
          const resolvedEmail =
            guardian?.email ?? `noreply-guardian-${guardianCtx.guardianId.slice(0, 8)}@schoolkit.ng`;

          const id = randomUUID();
          const reference = `PSK-${guardianCtx.schoolId}-${id}`;
          const payment = await db2.payment.create({
            data: {
              id, schoolId: guardianCtx.schoolId,
              invoiceId,
              studentId,
              amount: remaining,
              installmentId,
              method: "PAYSTACK",
              status: "PENDING", paystackReference: reference, idempotencyKey: key,
              publicCheckoutSubaccount: routed.subaccountCode, paystackData: { guardianCheckoutReturnTo: returnTo },
              recordedBy: null, // no staff actor — see PortalPaymentDto's own comment
            },
            select: { id: true },
          });

          await db2.auditLog.create({
            data: {
              schoolId: guardianCtx.schoolId,
              // Guardian id, not a User id — audit_logs.user_id carries no
              // FK constraint (see portal-auth.service.ts's login/accept
              // audit writes for the identical precedent). "Who performed
              // this action" is the intent, not specifically a staff User.
              userId: guardianCtx.guardianId,
              action: AUDIT_INIT,
              entityType: "payment",
              entityId: payment.id,
              ipAddress: reqCtx.ipAddress,
              metadata: { invoiceId, amount: remaining },
            },
          });

          return {
            kind: "NEW" as const, paymentId: payment.id, reference,
            customerEmail: resolvedEmail,
            amount: remaining,
            subaccountCode: routed.subaccountCode,
            schoolCode: school.slug,
          };
        }),
    );

    const { paymentId, reference } = reservation;
    if (reservation.kind === "REPLAY") return { authorizationUrl: reservation.authorizationUrl, paymentId, reference };
    const recover = () => new ConflictError(
      "GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", { paymentId, reference },
    );
    let authorizationUrl: string;
    try {
      const init = await this.paystack.initializeTransaction({
        amount: reservation.amount,
        email: reservation.customerEmail,
        reference,
        subaccount: reservation.subaccountCode,
        callbackUrl: paymentCallbackUrl(returnTo, reservation.schoolCode),
      });
      const url = new URL(init.authorization_url);
      if (init.reference !== reference || url.origin !== "https://checkout.paystack.com" ||
          url.username || url.password || url.pathname === "/") throw recover();
      authorizationUrl = url.toString();
    } catch {
      // An ambiguous provider response cannot safely retire this reference.
      throw recover();
    }

    const stored = await withTenant(guardianCtx.schoolId, (db) =>
      db.payment.updateMany({
        where: { schoolId: guardianCtx.schoolId, id: paymentId, status: "PENDING" },
        data: { publicCheckoutUrl: authorizationUrl },
      }),
    );
    if (stored.count !== 1) throw recover();
    return this.initiate(guardianCtx, studentId, invoiceId, reqCtx, returnTo, installmentId, stableRequestId);
  }

  // POST /portal/students/:id/wallet/top-up
  //
  // A parent adds any amount to the student's wallet (the student-credit
  // ledger, docs/modules/student-credit.md). Unlike invoice checkout the
  // amount is the parent's choice; everything else is server-decided: the
  // school's student-credit switch must be on, Paystack must be enabled
  // with a subaccount (money settles to the school; the wallet is only the
  // ledger), and the guardian must be linked to the student. The payment
  // row carries purpose = WALLET and no invoice; verified success grants
  // the full amount to the ledger (PaymentsService.applyPaystackSuccess).
  //
  // Idempotency mirrors invoice checkout: one requestId per top-up form,
  // reused on retry, so a lost response resumes the same checkout instead
  // of minting a second charge. A different requestId is a different
  // top-up — parents may legitimately top up more than once, so there is
  // no one-in-flight-per-student block here.
  async initiateWalletTopUp(
    guardianCtx: GuardianAuthContext,
    studentId: string,
    amountKobo: number,
    reqCtx: RequestContext,
    returnTo: PortalPayReturnTo = "portal",
    requestId?: string,
  ): Promise<PaystackInitResponseDto> {
    const stableRequestId = requestId ?? randomUUID();
    const key = `${GUARDIAN_CHECKOUT_KEY_PREFIX}${guardianCtx.guardianId}:wallet:${stableRequestId}`;
    const reservation = await withTenant(
      guardianCtx.schoolId,
      (db) =>
        withGuardian(guardianCtx.guardianId, studentId, db, async (db2) => {
          await db2.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
          const student = await db2.student.findFirst({
            where: { id: studentId, schoolId: guardianCtx.schoolId },
            select: { id: true },
          });
          if (!student) throw new NotFoundError("Student not found.");
          const existing = await db2.payment.findFirst({
            where: { schoolId: guardianCtx.schoolId, idempotencyKey: key },
            select: { id: true, invoiceId: true, purpose: true, studentId: true, amount: true, status: true,
              paystackReference: true, publicCheckoutUrl: true, publicCheckoutSubaccount: true, createdAt: true, paystackData: true },
          });
          if (existing) {
            if (existing.purpose !== "WALLET" || existing.invoiceId !== null ||
                existing.studentId !== studentId || existing.amount !== amountKobo ||
                (existing.status === "PENDING" && JSON.stringify(existing.paystackData) !== JSON.stringify({ guardianCheckoutReturnTo: returnTo }))) {
              throw new ConflictError("IDEMPOTENCY_CONFLICT", "This request belongs to a different payment target.");
            }
            if (existing.status !== "PENDING") {
              throw new ConflictError("GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", {
                paymentId: existing.id, reference: existing.paystackReference,
              });
            }
          }
          const school = await db2.school.findUnique({
            where: { id: guardianCtx.schoolId },
            select: { slug: true, featureSwitches: true },
          });
          const routed = (await settlementForStudent(db2, guardianCtx.schoolId, studentId)).paystack;
          // Wallet-off guard, checked on the school row inside the
          // transaction (never the cached read): no top-up row is created
          // for a school that has not switched the wallet on. A replay of
          // an already-created checkout is refused too — the parent is
          // told plainly instead of being sent to pay into a closed wallet.
          if (!this.features?.isOnFromStored("student-credit", school?.featureSwitches)) {
            throw new ForbiddenError(
              "STUDENT_CREDIT_DISABLED",
              "The student wallet is not switched on for this school. Please pay an invoice or contact the school.",
            );
          }
          if (!school || !routed.enabled || !routed.subaccountCode) {
            throw new ConflictError(
              "PAYSTACK_NOT_ENABLED",
              "Online payment is not enabled for this school. Please contact the school to add money to the wallet.",
            );
          }
          if (existing) {
            const reusable = existing.status === "PENDING" &&
              existing.publicCheckoutSubaccount === routed.subaccountCode &&
              Date.now() - existing.createdAt.getTime() < PAYSTACK_IN_FLIGHT_WINDOW_MS;
            if (reusable && existing.publicCheckoutUrl && existing.paystackReference) {
              return { kind: "REPLAY" as const, paymentId: existing.id, reference: existing.paystackReference,
                authorizationUrl: existing.publicCheckoutUrl };
            }
            throw new ConflictError("GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", {
              paymentId: existing.id, reference: existing.paystackReference,
            });
          }
          const guardian = await db2.guardian.findUnique({
            where: { id: guardianCtx.guardianId },
            select: { email: true },
          });
          const resolvedEmail =
            guardian?.email ?? `noreply-guardian-${guardianCtx.guardianId.slice(0, 8)}@schoolkit.ng`;
          const id = randomUUID();
          const reference = `PSK-${guardianCtx.schoolId}-${id}`;
          const payment = await db2.payment.create({
            data: {
              id, schoolId: guardianCtx.schoolId,
              invoiceId: null, purpose: "WALLET",
              studentId,
              amount: amountKobo,
              method: "PAYSTACK",
              status: "PENDING", paystackReference: reference, idempotencyKey: key,
              publicCheckoutSubaccount: routed.subaccountCode, paystackData: { guardianCheckoutReturnTo: returnTo },
              recordedBy: null,
            },
            select: { id: true },
          });
          await db2.auditLog.create({
            data: {
              schoolId: guardianCtx.schoolId,
              userId: guardianCtx.guardianId,
              action: AUDIT_INIT,
              entityType: "payment",
              entityId: payment.id,
              ipAddress: reqCtx.ipAddress,
              metadata: { purpose: "WALLET", studentId, amount: amountKobo },
            },
          });
          return {
            kind: "NEW" as const, paymentId: payment.id, reference,
            customerEmail: resolvedEmail,
            amount: amountKobo,
            subaccountCode: routed.subaccountCode,
            schoolCode: school.slug,
          };
        }),
    );

    const { paymentId, reference } = reservation;
    if (reservation.kind === "REPLAY") return { authorizationUrl: reservation.authorizationUrl, paymentId, reference };
    const recover = () => new ConflictError(
      "GUARDIAN_CHECKOUT_RECOVER", "Check this payment before starting another.", { paymentId, reference },
    );
    let authorizationUrl: string;
    try {
      const init = await this.paystack.initializeTransaction({
        amount: reservation.amount,
        email: reservation.customerEmail,
        reference,
        subaccount: reservation.subaccountCode,
        callbackUrl: paymentCallbackUrl(returnTo, reservation.schoolCode),
      });
      const url = new URL(init.authorization_url);
      if (init.reference !== reference || url.origin !== "https://checkout.paystack.com" ||
          url.username || url.password || url.pathname === "/") throw recover();
      authorizationUrl = url.toString();
    } catch {
      throw recover();
    }
    const stored = await withTenant(guardianCtx.schoolId, (db) =>
      db.payment.updateMany({
        where: { schoolId: guardianCtx.schoolId, id: paymentId, status: "PENDING" },
        data: { publicCheckoutUrl: authorizationUrl },
      }),
    );
    if (stored.count !== 1) throw recover();
    return this.initiateWalletTopUp(guardianCtx, studentId, amountKobo, reqCtx, returnTo, stableRequestId);
  }

  // GET /portal/payments/:reference
  //
  // Active verify-and-apply, delegating to PaymentsService.verifyAndApply —
  // the same narrow public method the staff verifyPaystack endpoint now
  // calls (see payments.service.ts). Superseded the original pure-read
  // design (see git history / journal for that reasoning): reporting only
  // came up short once actually checked — the callback page's ~20s polling
  // window can expire before the async webhook lands, and there is no
  // staff-side visibility into a guardian-initiated PENDING payment either,
  // so a guardian could be left with no real resolution path. This method
  // gives every poll a genuine independent chance to resolve the payment,
  // not just observe whatever the webhook happened to have already done.
  //
  // Authorization runs BEFORE any Paystack call: a plain tenant+guardian
  // lookup first (no verifyAndApply yet), so a cross-family/cross-tenant
  // caller is rejected without ever touching the Paystack API for a
  // reference they have no business polling.
  async verify(guardianCtx: GuardianAuthContext, reference: string): Promise<PortalPaymentDto> {
    const parsed = parsePaystackReference(reference);
    if (!parsed || parsed.schoolId !== guardianCtx.schoolId) {
      throw new NotFoundError("Payment not found.");
    }

    await withTenant(guardianCtx.schoolId, async (db) => {
      const payment = await db.payment.findUnique({
        where: { id: parsed.paymentId },
        select: { schoolId: true, studentId: true },
      });
      if (!payment || payment.schoolId !== guardianCtx.schoolId) {
        throw new NotFoundError("Payment not found.");
      }

      // withGuardian is checked AFTER partially resolving the resource —
      // can't check it before knowing which student the payment belongs
      // to, unlike every other portal endpoint so far where studentId is
      // a path param from the start.
      await withGuardian(guardianCtx.guardianId, payment.studentId, db, async () => undefined);
    });

    const dto = await this.paymentsService.verifyAndApply(guardianCtx.schoolId, reference);
    return toPortalPaymentDto(dto);
  }
}

/**
 * Where Paystack sends the browser after checkout. Chosen from a fixed list,
 * never from a client-supplied URL (see portal-pay.dto.ts). Both are portal
 * pages: an https callback is what Paystack expects, and the "app" page is the
 * one that hands over to schoolkit://payments/callback. "school" is the same
 * page at the school's own address, where that parent's sign-in lives.
 */
export function paymentCallbackUrl(returnTo: PortalPayReturnTo, schoolCode?: string | null): string {
  if (returnTo === "app") return `${portalBaseUrl()}/payments/callback/app`;
  if (returnTo === "school") return parentSiteUrl(schoolCode, "/payments/callback");
  return `${portalBaseUrl()}/payments/callback`;
}
