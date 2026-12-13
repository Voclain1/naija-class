import { Injectable, Optional } from "@nestjs/common";

import { ConfigService } from "@nestjs/config";

import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  type PaymentLinkStateDto,
  type StuckPaymentLinkDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { isPaystackPaymentRequestCode, PAYSTACK_PAYMENT_REQUEST_BASE } from "../../common/paystack/payment-request-code.js";
import { installmentOutstanding } from "../payments/installment-progress.js";
import { PaystackService } from "../../common/paystack/paystack.service.js";
import {
  claimArchiveAttempt,
  completeArchiveAttempt,
  failArchiveAttempt,
  nextArchiveRetryAt,
  releaseArchiveAttempt,
} from "./payment-link-invalidation.service.js";

interface RequestContext {
  ipAddress: string | null;
}

const ACTIVE_STATUSES = ["CREATING", "LIVE"] as const;
// Paystack's hosted Payment Request page greets the payer with customer.email
// even when first_name/last_name are populated. Keep this synthetic and
// deliberately human-readable: a per-link UUID here is parent-visible.
const PAYMENT_LINK_CUSTOMER_EMAIL = "parent@schoolkit.ng";

@Injectable()
export class PaymentLinksService {
  constructor(private readonly paystack: PaystackService, @Optional() private readonly config?: ConfigService) {}

  private expiresAt(): Date {
    const configured = this.config?.get<string>("PAYSTACK_PAYMENT_LINK_VALIDITY_MINUTES");
    const minutes = configured && /^[1-9]\d{0,4}$/.test(configured) && Number(configured) <= 43_200
      ? Number(configured)
      : 10_080;
    return new Date(Date.now() + minutes * 60_000);
  }

  async get(authCtx: AuthContext, invoiceId: string, installmentId: string | null = null): Promise<PaymentLinkStateDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true, studentId: true, status: true, totalDue: true, totalPaid: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");
      if (invoice.status === "PAID" || invoice.totalPaid >= invoice.totalDue) return { state: "NOT_CREATED", lifecycle: "ALREADY_PAID" };
      // A non-payable invoice never presents a payment URL through SchoolKit,
      // even if a historical (pre-#565) link row is still LIVE: the D-M06
      // marking pass + sweeper retire the provider request, and until then
      // this read path must not hand out a way to pay a dead invoice. Staff
      // visibility of an ARCHIVE_PENDING link is preserved below.
      const nonPayable = ["DRAFT", "CANCELLED", "REFUNDED"].includes(invoice.status);
      const studentLabel = await findStudentLabel(db, authCtx.schoolId, invoice.studentId);

      const school = await db.school.findUnique({
        where: { id: authCtx.schoolId },
        select: {
          name: true,
          paystackPaymentsEnabled: true,
          paystackSubaccountCode: true,
          paystackSplitCode: true,
        },
      });
      if (
        !school?.paystackPaymentsEnabled ||
        !school.paystackSubaccountCode ||
        !school.paystackSplitCode
      ) {
        return { state: "CONNECT_PAYSTACK" };
      }

      const active = await db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, installmentId, status: { in: [...ACTIVE_STATUSES] } },
        orderBy: { createdAt: "desc" },
      });
      if (active?.status === "CREATING" && !nonPayable) return { state: "CREATING" };
      if (active?.status === "LIVE" && !nonPayable) return active.expiresAt && active.expiresAt <= new Date()
        ? { state: "RETRYABLE_FAILURE", lifecycle: "EXPIRED", failureCode: "PAYMENT_LINK_EXPIRED" } : toLiveDto(active, school.name, studentLabel);
      const pending = await db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, installmentId, status: "ARCHIVE_PENDING" },
        select: { id: true, retryCount: true, lastAttemptAt: true },
      });
      if (pending) {
        return {
          state: "CREATING",
          lifecycle: "INVALIDATION_PENDING",
          retryCount: pending.retryCount,
          lastAttemptAt: pending.lastAttemptAt ? pending.lastAttemptAt.toISOString() : null,
          nextRetryAt: nextArchiveRetryAt(pending.lastAttemptAt, pending.retryCount).toISOString(),
        };
      }

      if (nonPayable) return { state: "NOT_CREATED" };
      const failed = await db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, installmentId, status: "CREATE_FAILED" },
        orderBy: { createdAt: "desc" },
        select: { failureCode: true },
      });
      return failed
        ? { state: "RETRYABLE_FAILURE", failureCode: failed.failureCode }
        : { state: "NOT_CREATED" };
    });
  }

  async create(
    authCtx: AuthContext,
    invoiceId: string,
    reqCtx: RequestContext,
    installmentId: string | null = null,
    // C7 bypass: exactly one ARCHIVE_PENDING link id that an audited manual
    // bypass (createReplacementBypass) has cleared for replacement. Never
    // set by a normal create call — see §3.4 of the phase-2 spec.
    opts?: { bypassStuckLinkId?: string },
  ): Promise<PaymentLinkStateDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);

    const prepared = await withTenant(authCtx.schoolId, async (db) => {
      await db.$queryRaw`SELECT id FROM invoices WHERE school_id = ${authCtx.schoolId} AND id = ${invoiceId} FOR UPDATE`;
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true, studentId: true, totalDue: true, totalPaid: true, status: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");
      const studentLabel = await findStudentLabel(db, authCtx.schoolId, invoice.studentId);
      if (["DRAFT", "PAID", "CANCELLED", "REFUNDED"].includes(invoice.status)) {
        throw new ConflictError(
          "PAYMENT_LINK_INVOICE_NOT_PAYABLE",
          "A payment link cannot be created for this invoice status.",
        );
      }
      const invoiceBalance = invoice.totalDue - invoice.totalPaid;
      const target = installmentId
        ? await installmentOutstanding(db, authCtx.schoolId, invoiceId, installmentId, invoice.totalPaid)
        : invoiceBalance;
      if (target == null) throw new NotFoundError("Instalment not found.");
      const amount = Math.min(invoiceBalance, target);
      if (amount <= 0) {
        throw new ConflictError(
          "PAYMENT_LINK_NO_BALANCE",
          "This invoice has no outstanding balance.",
        );
      }
      const school = await db.school.findUnique({
        where: { id: authCtx.schoolId },
        select: {
          name: true,
          paystackPaymentsEnabled: true,
          paystackSubaccountCode: true,
          paystackSplitCode: true,
        },
      });
      if (
        !school?.paystackPaymentsEnabled ||
        !school.paystackSubaccountCode ||
        !school.paystackSplitCode
      ) {
        throw new ConflictError(
          "PAYSTACK_NOT_CONFIGURED",
          "Connect Paystack before creating a payment link.",
        );
      }

      const now = new Date();
      const expired = await db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, installmentId, status: "LIVE", expiresAt: { lte: now } },
        select: { id: true },
      });
      if (expired) {
        await db.$executeRaw`UPDATE payment_links SET invalidated_at = COALESCE(invalidated_at, expires_at)
          WHERE id = ${expired.id} AND school_id = ${authCtx.schoolId}`;
        await db.paymentLink.updateMany({
          where: { id: expired.id, schoolId: authCtx.schoolId, status: "LIVE" },
          data: { status: "ARCHIVE_PENDING", hostedUrl: null, failureCode: "PAYSTACK_PAYMENT_REQUEST_ARCHIVE_FAILED" },
        });
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId, userId: authCtx.userId, action: "payment-link.expired",
            entityType: "payment_link", entityId: expired.id, metadata: { invoiceId },
          },
        });
      }
      const existing = await db.paymentLink.findFirst({
        where: {
          schoolId: authCtx.schoolId, invoiceId, installmentId,
          ...(opts?.bypassStuckLinkId ? { id: { not: opts.bypassStuckLinkId } } : {}),
          OR: [
            { status: { in: ["CREATING", "LIVE"] } },
            { status: "ARCHIVE_PENDING", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
          ],
        },
        orderBy: { createdAt: "desc" },
      });
      if (existing) return { existing, schoolName: school.name, studentLabel } as const;
      const link = await db.paymentLink.create({
        data: { schoolId: authCtx.schoolId, invoiceId, installmentId, amount, createdBy: authCtx.userId, expiresAt: this.expiresAt() },
      });
      return { link, splitCode: school.paystackSplitCode, schoolName: school.name, studentLabel };
    });

    const existing = "existing" in prepared ? prepared.existing : undefined;
    if (existing) {
      if (existing.status === "ARCHIVE_PENDING") {
        return {
          state: "CREATING",
          lifecycle: "INVALIDATION_PENDING",
          retryCount: existing.retryCount,
          lastAttemptAt: existing.lastAttemptAt ? existing.lastAttemptAt.toISOString() : null,
          nextRetryAt: nextArchiveRetryAt(existing.lastAttemptAt, existing.retryCount).toISOString(),
        };
      }
      if (existing.status === "LIVE" && existing.expiresAt && existing.expiresAt <= new Date()) return { state: "RETRYABLE_FAILURE", lifecycle: "EXPIRED", failureCode: "PAYMENT_LINK_EXPIRED" };
      return existing.status === "LIVE"
        ? toLiveDto(existing, prepared.schoolName, prepared.studentLabel)
        : { state: "CREATING" };
    }
    const link = prepared.link;
    if (!link) throw new Error("Payment link reservation was not returned");

    const syntheticEmail = PAYMENT_LINK_CUSTOMER_EMAIL;
    let requestCode: string | undefined;
    try {
      const customer = await this.paystack.createCustomer({
        email: syntheticEmail,
        firstName: "Parent",
        lastName: "School Fees",
      });
      await withTenant(authCtx.schoolId, (db) =>
        db.paymentLink.update({
          where: { id: link.id },
          data: { paystackCustomerCode: customer.customer_code, lastAttemptAt: new Date() },
        }),
      );

      const metadata = {
        schoolKitPaymentLinkId: link.id,
        schoolId: authCtx.schoolId,
        invoiceId,
      };
      const created = await this.paystack.createPaymentRequest({
        customerCode: customer.customer_code,
        amount: link.amount,
        description: `${prepared.schoolName} invoice payment`,
        splitCode: prepared.splitCode,
        ...(link.expiresAt && { dueDate: link.expiresAt.toISOString() }),
        metadata,
      });
      if (!isPaystackPaymentRequestCode(created.request_code)) {
        throw new ConflictError("PAYSTACK_PAYMENT_REQUEST_MISMATCH", "Paystack returned an invalid payment request code.");
      }
      requestCode = created.request_code;
      const fetched = await this.paystack.getPaymentRequest(requestCode);
      if (
        fetched.request_code !== requestCode ||
        fetched.archived ||
        fetched.amount !== link.amount ||
        fetched.currency !== "NGN" ||
        fetched.split_code !== prepared.splitCode ||
        fetched.customer.customer_code !== customer.customer_code ||
        fetched.customer.email !== syntheticEmail ||
        fetched.metadata?.schoolKitPaymentLinkId !== link.id ||
        fetched.metadata?.schoolId !== authCtx.schoolId ||
        fetched.metadata?.invoiceId !== invoiceId
      ) {
        throw new ConflictError(
          "PAYSTACK_PAYMENT_REQUEST_MISMATCH",
          "Paystack did not persist the required payment-link routing and correlation fields.",
        );
      }

      return await withTenant(authCtx.schoolId, async (db) => {
        // Serialize publication of the link with invoice updates and invalidation.
        const [current] = await db.$queryRaw<{ outstanding: number; total_paid: number; status: string }[]>`
          SELECT total_due - total_paid AS outstanding, total_paid, status::text
          FROM invoices WHERE school_id = ${authCtx.schoolId} AND id = ${invoiceId} FOR UPDATE`;
        const target = current && installmentId
          ? await installmentOutstanding(db, authCtx.schoolId, invoiceId, installmentId, current.total_paid)
          : current?.outstanding;
        if (!current || target == null || (link.expiresAt && link.expiresAt <= new Date()) || Math.min(current.outstanding, target) !== link.amount || ["DRAFT", "PAID", "CANCELLED", "REFUNDED"].includes(current.status)) {
          throw new ConflictError("PAYMENT_LINK_BALANCE_CHANGED", "The outstanding invoice changed during payment link creation.");
        }
        const hostedUrl = `${PAYSTACK_PAYMENT_REQUEST_BASE}${fetched.request_code}`;
        const live = await db.paymentLink.update({
          where: { id: link.id },
          data: {
            requestId: BigInt(fetched.id),
            requestCode: fetched.request_code,
            hostedUrl,
            paystackCustomerCode: customer.customer_code,
            status: "LIVE",
            failureCode: null,
          },
        });
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: "payment-link.create",
            entityType: "payment_link",
            entityId: live.id,
            ipAddress: reqCtx.ipAddress,
            metadata: { invoiceId, amount: live.amount, requestCode: live.requestCode },
          },
        });
        return toLiveDto(live, prepared.schoolName, prepared.studentLabel);
      });
    } catch (error) {
      let archivePending = false;
      if (requestCode) {
        try {
          await this.paystack.archivePaymentRequest(requestCode);
        } catch {
          archivePending = true;
        }
      }
      await withTenant(authCtx.schoolId, (db) =>
        db.paymentLink.update({
          where: { id: link.id },
          data: {
            status: archivePending ? "ARCHIVE_PENDING" : "CREATE_FAILED",
            ...(archivePending ? { requestCode } : {}),
            failureCode: domainFailureCode(error),
            retryCount: { increment: 1 },
            lastAttemptAt: new Date(),
          },
        }),
      );
      throw error;
    }
  }

  /** Staff stuck-link list (C7 §3.3): every ARCHIVE_PENDING link in the school, oldest attempt first. */
  async listStuck(authCtx: AuthContext): Promise<StuckPaymentLinkDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const links = await db.paymentLink.findMany({
        where: { schoolId: authCtx.schoolId, status: "ARCHIVE_PENDING" },
        orderBy: [{ lastAttemptAt: "asc" }, { createdAt: "asc" }],
        take: 100,
      });
      if (links.length === 0) return [];
      const invoices = await db.invoice.findMany({
        where: { schoolId: authCtx.schoolId, id: { in: [...new Set(links.map((l) => l.invoiceId))] } },
        select: { id: true, studentId: true },
      });
      const students = await db.student.findMany({
        where: { schoolId: authCtx.schoolId, id: { in: [...new Set(invoices.map((i) => i.studentId))] } },
        select: { id: true, firstName: true, lastName: true, admissionNumber: true },
      });
      const invoiceById = new Map(invoices.map((i) => [i.id, i]));
      const studentById = new Map(students.map((s) => [s.id, s]));
      return links.map((link) => {
        const student = studentById.get(invoiceById.get(link.invoiceId)?.studentId ?? "");
        return {
          linkId: link.id,
          invoiceId: link.invoiceId,
          studentName: student ? `${student.firstName} ${student.lastName}` : null,
          admissionNumber: student?.admissionNumber ?? null,
          requestCode: link.requestCode ?? "",
          retryCount: link.retryCount,
          lastAttemptAt: link.lastAttemptAt ? link.lastAttemptAt.toISOString() : null,
          nextRetryAt: nextArchiveRetryAt(link.lastAttemptAt, link.retryCount).toISOString(),
          expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null,
        };
      });
    });
  }

  /**
   * Manual bypass for a stuck ARCHIVE_PENDING link (C7 §3.4). Only after the
   * link has been stuck for more than 24 hours, with a reason and explicit
   * confirmation. First re-verifies via GET: if Paystack says archived, the
   * old link is marked ARCHIVED and the bypass is unnecessary; if the request
   * is still live, the replacement link is created anyway and the old request
   * is LEFT ARCHIVE_PENDING with the sweeper still retrying it. The
   * two-live-requests risk is accepted explicitly, per link, with an audit
   * row (payment-link.archive-bypass); whichever request is paid first
   * allocates, the second allocates 0. Never auto-bypassed.
   */
  async createReplacementBypass(
    authCtx: AuthContext,
    invoiceId: string,
    input: { reason: string; confirm: true },
    reqCtx: RequestContext,
  ): Promise<PaymentLinkStateDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const stuck = await withTenant(authCtx.schoolId, async (db) => {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");
      return db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, status: "ARCHIVE_PENDING" },
        orderBy: { createdAt: "desc" },
      });
    });
    if (!stuck) {
      throw new ConflictError("PAYMENT_LINK_NOT_STUCK", "There is no stuck payment link for this invoice.");
    }
    if (!stuck.requestCode) {
      throw new ConflictError("PAYMENT_LINK_NOT_STUCK", "The stuck link has no Paystack request to verify.");
    }
    const stuckSince = stuck.invalidatedAt ?? stuck.updatedAt ?? stuck.createdAt;
    const stuckMs = Date.now() - stuckSince.getTime();
    if (stuckMs <= 24 * 3_600_000) {
      throw new ConflictError(
        "PAYMENT_LINK_BYPASS_TOO_EARLY",
        "This link has been stuck for less than 24 hours. Wait for the automatic retry, or use Retry-now.",
      );
    }
    // Provider truth first: the archive may have succeeded while our retry
    // was failing to record it. Claim the archival lease first so this
    // verification cannot race an active sweeper/event/manual attempt or
    // duplicate its completion audit.
    const token = await withTenant(authCtx.schoolId, (db) =>
      claimArchiveAttempt(db, authCtx.schoolId, stuck.id),
    );
    if (!token) {
      throw new ConflictError(
        "PAYMENT_LINK_ARCHIVE_IN_PROGRESS",
        "This payment link is already being archived.",
      );
    }
    let fetched: Awaited<ReturnType<PaystackService["getPaymentRequest"]>>;
    try {
      fetched = await this.paystack.getPaymentRequest(stuck.requestCode);
    } catch (error) {
      await withTenant(authCtx.schoolId, (db) =>
        releaseArchiveAttempt(db, authCtx.schoolId, stuck.id, token, {
          failureCode: stuck.failureCode,
          lastAttemptAt: stuck.lastAttemptAt,
        }),
      );
      throw error;
    }
    if (fetched.archived) {
      await withTenant(authCtx.schoolId, (db) =>
        completeArchiveAttempt(
          db,
          authCtx.schoolId,
          { id: stuck.id, invoiceId, requestCode: stuck.requestCode },
          token,
          {
            userId: authCtx.userId,
            ipAddress: reqCtx.ipAddress,
            metadata: { reason: "verified-archived-on-bypass-check" },
          },
        ),
      );
      return this.get(authCtx, invoiceId, stuck.installmentId);
    }
    await withTenant(authCtx.schoolId, (db) =>
      releaseArchiveAttempt(db, authCtx.schoolId, stuck.id, token, {
        failureCode: stuck.failureCode,
        lastAttemptAt: stuck.lastAttemptAt,
      }),
    );
    await withTenant(authCtx.schoolId, (db) =>
      db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId, userId: authCtx.userId, action: "payment-link.archive-bypass",
          entityType: "payment_link", entityId: stuck.id, ipAddress: reqCtx.ipAddress,
          metadata: {
            invoiceId,
            linkId: stuck.id,
            requestCode: stuck.requestCode,
            retryCount: stuck.retryCount,
            stuckHours: Math.round(stuckMs / 3_600_000),
            reason: input.reason,
          },
        },
      }),
    );
    return this.create(authCtx, invoiceId, reqCtx, stuck.installmentId, { bypassStuckLinkId: stuck.id });
  }

  async archive(
    authCtx: AuthContext,
    invoiceId: string,
    reqCtx: RequestContext,
    installmentId: string | null = null,
  ): Promise<PaymentLinkStateDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);

    const link = await withTenant(authCtx.schoolId, async (db) => {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");

      const active = await db.paymentLink.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, installmentId, status: { in: ["LIVE", "ARCHIVE_PENDING"] } },
        orderBy: { createdAt: "desc" },
        select: { id: true, requestCode: true },
      });
      if (!active?.requestCode) {
        throw new ConflictError(
          "PAYMENT_LINK_NOT_LIVE",
          "There is no live payment link to archive.",
        );
      }

      // Same exclusive lease as event-driven/scheduled archival: an active
      // attempt by any path makes manual retry conflict, never overlap.
      const token = await claimArchiveAttempt(db, authCtx.schoolId, active.id, { allowLive: true });
      if (!token) {
        throw new ConflictError(
          "PAYMENT_LINK_ARCHIVE_IN_PROGRESS",
          "This payment link is already being archived.",
        );
      }
      await db.$executeRaw`UPDATE payment_links SET invalidated_at = COALESCE(invalidated_at, now())
        WHERE id = ${active.id} AND school_id = ${authCtx.schoolId}`;
      return {
        id: active.id,
        requestCode: active.requestCode,
        token,
      };
    });

    try {
      // GET-verify first, consistent with scheduled/event-driven archival:
      // if Paystack already shows the request archived (lost response to an
      // earlier POST), complete locally without a duplicate POST. A GET
      // failure fails closed into the same guarded failure accounting.
      const remote = await this.paystack.getPaymentRequest(link.requestCode);
      if (!remote.archived) {
        await this.paystack.archivePaymentRequest(link.requestCode);
      }
    } catch (error) {
      await withTenant(authCtx.schoolId, (db) =>
        failArchiveAttempt(db, authCtx.schoolId, link.id, link.token),
      );
      throw error;
    }

    await withTenant(authCtx.schoolId, (db) =>
      completeArchiveAttempt(
        db,
        authCtx.schoolId,
        { id: link.id, invoiceId, requestCode: link.requestCode },
        link.token,
        {
          userId: authCtx.userId,
          ipAddress: reqCtx.ipAddress,
          metadata: { reason: "manually-requested" },
        },
      ),
    );
    return this.get(authCtx, invoiceId, installmentId);
  }
}

function domainFailureCode(error: unknown): string {
  if (typeof error === "object" && error && "code" in error && typeof error.code === "string") {
    return error.code.slice(0, 100);
  }
  return "PAYSTACK_PAYMENT_LINK_CREATE_FAILED";
}

function toLiveDto(row: {
  id: string;
  hostedUrl: string | null;
  expiresAt: Date | null;
  requestCode: string | null;
  amount: number;
  currency: string;
  createdAt: Date;
}, schoolName: string, studentLabel: string): PaymentLinkStateDto {
  if (!row.hostedUrl || !row.requestCode || row.currency !== "NGN") {
    throw new ConflictError("PAYMENT_LINK_CORRUPT", "The stored payment link is incomplete.");
  }
  return {
    state: "LIVE",
    id: row.id,
    url: row.hostedUrl,
    amount: row.amount,
    currency: "NGN",
    schoolName,
    studentLabel,
    requestCode: row.requestCode,
    createdAt: row.createdAt.toISOString(),
    ...(row.expiresAt && { expiresAt: row.expiresAt.toISOString() }),
  };
}

async function findStudentLabel(
  db: Parameters<Parameters<typeof withTenant>[1]>[0],
  schoolId: string,
  studentId: string,
): Promise<string> {
  const student = await db.student.findFirst({
    where: { id: studentId, schoolId },
    select: { firstName: true, lastName: true, admissionNumber: true },
  });
  return student
    ? `${student.firstName} ${student.lastName} (${student.admissionNumber})`
    : studentId;
}
