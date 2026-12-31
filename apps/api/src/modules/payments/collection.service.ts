import { Injectable } from "@nestjs/common";

import type { PrismaClient } from "@school-kit/db";
import {
  buildCollectionReference, ConflictError, NotFoundError, ValidationError, parseCollectionReference,
  type CollectionIdentityDto, type CollectionTransactionDetailDto, type CollectionTransactionType, type CollectionTransactionsDto,
  type RecordInboundCreditInput,
} from "@school-kit/types";

import { StudentCreditService } from "./student-credit.service.js";
import { settlementForStudent } from "../bank-transfers/settlement-routing.js";

// Collection alternative: direct transfer to the school's settlement
// account + evidently-clear student reference in narration, matched into
// the static portal wallet. Unmatched credits queue for the bursar;
// duplicate bank references never grant twice. The future virtual-account
// rail feeds this same matching/ledger path (virtual-account-provider.ts).
@Injectable()
export class CollectionService {
  constructor(private readonly credit: StudentCreditService) {}

  async identity(db: PrismaClient, schoolId: string, studentId: string): Promise<CollectionIdentityDto> {
    const [school, student, va] = await Promise.all([
      db.school.findUnique({ where: { id: schoolId }, select: {
        name: true, slug: true, bankName: true, bankAccountName: true,
        bankAccountNumber: true, bankDetailsEnabled: true } }),
      db.student.findFirst({ where: { id: studentId, schoolId }, select: {
        firstName: true, lastName: true, admissionNumber: true } }),
      db.virtualAccountAssignment.findFirst({ where: { schoolId, studentId, status: "ACTIVE" } }),
    ]);
    if (!school || !student) throw new NotFoundError("STUDENT_NOT_FOUND", "Student not found.");
    const config = await this.credit.config(db, schoolId);
    const reference = buildCollectionReference({
      schoolSlug: school.slug, schoolName: school.name,
      admissionNumber: student.admissionNumber,
      firstName: student.firstName, lastName: student.lastName });
    const routed = (await settlementForStudent(db, schoolId, studentId)).transfer;
    const settlement = routed.bankDetailsEnabled && routed.bankName?.trim()
      && routed.bankAccountName?.trim() && routed.bankAccountNumber?.trim()
      ? { bankName: routed.bankName, accountName: routed.bankAccountName, accountNumber: routed.bankAccountNumber }
      : null;
    return {
      studentId, studentName: `${student.firstName} ${student.lastName}`,
      admissionNumber: student.admissionNumber, schoolName: school.name,
      reference, displayName: `${school.name} / ${student.firstName} ${student.lastName} (${student.admissionNumber})`,
      walletBalanceKobo: await this.credit.balance(db, schoolId, studentId),
      walletEnabled: config.enabled, settlement,
      virtualAccount: va
        ? { status: "ACTIVE", accountNumber: va.accountNumber, displayName: va.displayName, provider: va.provider }
        : { status: "DISABLED", accountNumber: null, displayName: null, provider: null },
    };
  }

  private async lockBankReference(db: PrismaClient, schoolId: string, bankReference: string) {
    await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${schoolId}:${bankReference}`}, 0))::text AS locked`;
  }
  private async lockInbound(db: PrismaClient, schoolId: string, creditId: string) {
    await db.$queryRaw`SELECT id FROM collection_inbound_credits WHERE id = ${creditId} AND school_id = ${schoolId} FOR UPDATE`;
  }
  private async assertStudentInSchool(db: PrismaClient, schoolId: string, studentId: string) {
    const student = await db.student.findFirst({ where: { id: studentId, schoolId }, select: { id: true } });
    if (!student) throw new ValidationError("STUDENT_NOT_IN_SCHOOL", "That student does not belong to this school.");
  }

  /** Record a credit seen on the school statement. Idempotent on bankReference. */
  async recordInbound(db: PrismaClient, args: {
    schoolId: string; actorUserId: string; input: RecordInboundCreditInput;
  }) {
    if (args.input.studentId) await this.assertStudentInSchool(db, args.schoolId, args.input.studentId);
    await this.lockBankReference(db, args.schoolId, args.input.bankReference);
    const existing = await db.collectionInboundCredit.findUnique({
      where: { schoolId_bankReference: { schoolId: args.schoolId, bankReference: args.input.bankReference } } });
    if (existing) {
      if (existing.amountKobo !== args.input.amountKobo) throw new ConflictError("INBOUND_REFERENCE_CONFLICT", "That bank reference was already recorded with a different amount.");
      if (args.input.studentId && existing.studentId && existing.studentId !== args.input.studentId) throw new ConflictError("INBOUND_ALREADY_MATCHED", "That bank credit is already matched to another student.");
      const studentId = args.input.studentId ?? existing.studentId;
      if (studentId && !existing.paymentId) {
        const credit = await this.resolveInbound(db, { schoolId: args.schoolId, actorUserId: args.actorUserId, creditId: existing.id, studentId, reason: "Matched on re-record" });
        return { credit, duplicate: true };
      }
      return { credit: existing, duplicate: true };
    }

    const parsed = parseCollectionReference(args.input.narration);
    let studentId = args.input.studentId ?? null;
    if (!studentId && parsed?.checksumValid) {
      const school = await db.school.findUnique({ where: { id: args.schoolId }, select: { slug: true, name: true } });
      const students = await db.student.findMany({ where: { schoolId: args.schoolId },
        select: { id: true, firstName: true, lastName: true, admissionNumber: true } });
      const match = students.find((s) => buildCollectionReference({
        schoolSlug: school?.slug ?? "", schoolName: school?.name ?? "",
        admissionNumber: s.admissionNumber, firstName: s.firstName, lastName: s.lastName }) === parsed.reference);
      studentId = match?.id ?? null;
    }
    const credit = await db.collectionInboundCredit.create({ data: {
      schoolId: args.schoolId, studentId,
      status: studentId && (await this.credit.config(db, args.schoolId)).enabled ? "MATCHED" : "UNMATCHED",
      amountKobo: args.input.amountKobo, narration: args.input.narration,
      parsedReference: parsed?.reference ?? null, payerName: args.input.payerName,
      bankReference: args.input.bankReference, creditedAt: new Date(args.input.creditedAt),
      createdBy: args.actorUserId } });
    if (studentId && credit.status === "MATCHED") await this.grant(db, args.schoolId, args.actorUserId, credit.id);
    return { credit: await db.collectionInboundCredit.findUniqueOrThrow({ where: { id: credit.id } }), duplicate: false };
  }

  async resolveInbound(db: PrismaClient, args: {
    schoolId: string; actorUserId: string; creditId: string; studentId: string; reason: string;
  }) {
    await this.assertStudentInSchool(db, args.schoolId, args.studentId);
    await this.lockInbound(db, args.schoolId, args.creditId);
    const credit = await db.collectionInboundCredit.findFirst({
      where: { id: args.creditId, schoolId: args.schoolId } });
    if (!credit) throw new NotFoundError("INBOUND_CREDIT_NOT_FOUND", "Inbound credit not found.");
    if (credit.status === "MATCHED" && credit.paymentId) {
      if (credit.studentId !== args.studentId) throw new ConflictError("INBOUND_ALREADY_MATCHED", "That bank credit is already matched to another student.");
      return credit;
    }
    if (credit.status !== "UNMATCHED" && credit.status !== "MATCHED") throw new ConflictError("INBOUND_NOT_RESOLVABLE", `That bank credit is ${credit.status.toLowerCase()} and cannot be matched.`);
    if (!(await this.credit.config(db, args.schoolId)).enabled)
      throw new ValidationError("STUDENT_CREDIT_DISABLED", "The student wallet is switched off for this school. Turn it on before matching bank credits to wallets.");
    // MATCHED with no payment = grant never completed; resolving finishes it.
    await db.collectionInboundCredit.update({ where: { id: credit.id }, data: {
      studentId: args.studentId, status: "MATCHED", resolvedBy: args.actorUserId,
      resolvedAt: credit.resolvedAt ?? new Date(), resolutionNote: args.reason } });
    await this.grant(db, args.schoolId, args.actorUserId, credit.id);
    return db.collectionInboundCredit.findUniqueOrThrow({ where: { id: credit.id } });
  }

  private async grant(db: PrismaClient, schoolId: string, actorUserId: string, creditId: string) {
    await this.lockInbound(db, schoolId, creditId);
    const credit = await db.collectionInboundCredit.findFirst({ where: { id: creditId, schoolId } });
    if (!credit?.studentId || credit.paymentId) return;
    if (!(await this.credit.config(db, schoolId)).enabled) {
      await db.collectionInboundCredit.update({ where: { id: credit.id }, data: { status: "UNMATCHED" } });
      return;
    }
    await this.assertStudentInSchool(db, schoolId, credit.studentId);
    const payment = await db.payment.create({ data: {
      schoolId, studentId: credit.studentId, invoiceId: null, purpose: "WALLET",
      amount: credit.amountKobo, allocatedKobo: 0, method: "BANK_TRANSFER",
      status: "SUCCESS", reference: credit.parsedReference ?? credit.bankReference,
      recordedBy: actorUserId, paidAt: credit.creditedAt,
      idempotencyKey: `collection-inbound:${credit.id}` } });
    const claimed = await db.collectionInboundCredit.updateMany({ where: { id: credit.id, schoolId, paymentId: null }, data: { paymentId: payment.id } });
    if (claimed.count !== 1) throw new ConflictError("INBOUND_ALREADY_GRANTED", "That bank credit has already been granted.");
    await this.credit.grantWalletTopUp(db, {
      schoolId, studentId: credit.studentId, paymentId: payment.id,
      amountKobo: credit.amountKobo, actorUserId });
    await db.auditLog.create({ data: {
      schoolId, userId: actorUserId, action: "collection.inbound-matched",
      entityType: "CollectionInboundCredit", entityId: credit.id,
      metadata: { studentId: credit.studentId, amountKobo: credit.amountKobo, paymentId: payment.id } } });
  }

  async transactions(db: PrismaClient, schoolId: string, opts: { from?: string; to?: string; limit?: number } = {}): Promise<CollectionTransactionsDto> {
    const take = opts.limit ?? 200;
    // Africa/Lagos is UTC+1 year-round: [from 00:00 Lagos, to+1 00:00 Lagos).
    const start = opts.from ? new Date(`${opts.from}T00:00:00+01:00`) : undefined;
    const end = opts.to ? new Date(new Date(`${opts.to}T00:00:00+01:00`).getTime() + 86400000) : undefined;
    if ((start && isNaN(start.getTime())) || (end && isNaN(end.getTime())) || (start && end && end.getTime() - start.getTime() > 367 * 86400000))
      throw new ValidationError("INVALID_DATE_WINDOW", "Date window must be valid and at most one year.");
    const range = start || end ? { ...(start ? { gte: start } : {}), ...(end ? { lt: end } : {}) } : undefined;
    const payWhere = { schoolId, ...(range ? { OR: [{ paidAt: range }, { paidAt: null, createdAt: range }] } : {}) };
    const [payments, claims, refunds, inbound, collected, wallet, refundAgg, pendingClaims, unmatched, matchedAgg, unmatchedAgg, duplicates] = await Promise.all([
      db.payment.findMany({ where: payWhere, orderBy: { createdAt: "desc" }, take: take + 1,
        select: { id: true, studentId: true, amount: true, status: true, purpose: true,
          reference: true, paystackReference: true, receiptNumber: true, invoiceId: true, paidAt: true, createdAt: true } }),
      db.bankTransferClaim.findMany({ where: { schoolId, ...(range ? { createdAt: range } : {}) }, orderBy: { createdAt: "desc" }, take: take + 1,
        select: { id: true, studentId: true, claimedKobo: true, status: true, bankReference: true, createdAt: true } }),
      db.refund.findMany({ where: { schoolId, ...(range ? { createdAt: range } : {}) }, orderBy: { createdAt: "desc" }, take: take + 1,
        select: { id: true, amount: true, status: true, createdAt: true, payment: { select: { studentId: true, invoiceId: true } } } }),
      db.collectionInboundCredit.findMany({ where: { schoolId, ...(range ? { creditedAt: range } : {}) }, orderBy: { creditedAt: "desc" }, take: take + 1 }),
      db.payment.aggregate({ where: { ...payWhere, status: "SUCCESS" }, _sum: { amount: true } }),
      db.payment.aggregate({ where: { ...payWhere, status: "SUCCESS", purpose: "WALLET" }, _sum: { amount: true } }),
      db.refund.aggregate({ where: { schoolId, status: "PROCESSED", ...(range ? { createdAt: range } : {}) }, _sum: { amount: true } }),
      db.bankTransferClaim.count({ where: { schoolId, status: "PENDING" } }),
      db.collectionInboundCredit.count({ where: { schoolId, status: "UNMATCHED" } }),
      db.collectionInboundCredit.aggregate({ where: { schoolId, status: "MATCHED", ...(range ? { creditedAt: range } : {}) }, _sum: { amountKobo: true } }),
      db.collectionInboundCredit.aggregate({ where: { schoolId, status: "UNMATCHED" }, _sum: { amountKobo: true } }),
      db.collectionInboundCredit.count({ where: { schoolId, status: "DUPLICATE", ...(range ? { creditedAt: range } : {}) } }),
    ]);
    const studentIds = [...new Set([...payments.map((r) => r.studentId), ...claims.map((r) => r.studentId), ...refunds.map((r) => r.payment.studentId), ...inbound.map((r) => r.studentId).filter((id): id is string => Boolean(id))])];
    const students = await db.student.findMany({ where: { schoolId, id: { in: studentIds } },
      select: { id: true, firstName: true, lastName: true, admissionNumber: true } });
    const byId = new Map(students.map((s) => [s.id, s]));
    const name = (id: string | null) => id && byId.has(id) ? `${byId.get(id)!.firstName} ${byId.get(id)!.lastName}` : null;
    const adm = (id: string | null) => id ? byId.get(id)?.admissionNumber ?? null : null;
    const allRows: CollectionTransactionsDto["rows"] = [
      ...payments.map((p) => ({ id: p.id, type: p.purpose === "WALLET" ? "WALLET_TOPUP" as const : "PAYMENT" as const,
        status: p.status, studentId: p.studentId, invoiceId: p.invoiceId, studentName: name(p.studentId), admissionNumber: adm(p.studentId),
        amountKobo: p.amount, reference: p.reference ?? p.paystackReference, receiptNumber: p.receiptNumber,
        occurredAt: (p.paidAt ?? p.createdAt).toISOString() })),
      ...claims.map((c) => ({ id: c.id, type: "BANK_CLAIM" as const, status: c.status, studentId: c.studentId, invoiceId: null,
        studentName: name(c.studentId), admissionNumber: adm(c.studentId), amountKobo: c.claimedKobo,
        reference: c.bankReference, receiptNumber: null, occurredAt: c.createdAt.toISOString() })),
      ...refunds.map((r) => ({ id: r.id, type: "REFUND" as const, status: r.status, studentId: r.payment.studentId, invoiceId: r.payment.invoiceId,
        studentName: name(r.payment.studentId), admissionNumber: adm(r.payment.studentId), amountKobo: -r.amount,
        reference: null, receiptNumber: null, occurredAt: r.createdAt.toISOString() })),
      ...inbound.filter((c) => c.status !== "MATCHED").map((c) => ({ id: c.id, type: "INBOUND_CREDIT" as const,
        status: c.status, studentId: c.studentId, invoiceId: null, studentName: name(c.studentId), admissionNumber: adm(c.studentId),
        amountKobo: c.amountKobo, reference: c.parsedReference ?? c.bankReference, receiptNumber: null,
        occurredAt: c.creditedAt.toISOString() })),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    return { window: { from: opts.from ?? null, to: opts.to ?? null, timezone: "Africa/Lagos" },
      hasMore: allRows.length > take, rows: allRows.slice(0, take), summary: {
      collectedKobo: collected._sum.amount ?? 0,
      walletTopUpsKobo: wallet._sum.amount ?? 0,
      pendingClaims, unmatchedCredits: unmatched,
      refundsKobo: refundAgg._sum.amount ?? 0 },
      reconciliation: {
        matchedKobo: matchedAgg._sum.amountKobo ?? 0,
        unmatchedKobo: unmatchedAgg._sum.amountKobo ?? 0,
        duplicateCredits: duplicates } };
  }

  private async studentRef(db: PrismaClient, schoolId: string, studentId: string | null) {
    if (!studentId) return null;
    const student = await db.student.findFirst({ where: { id: studentId, schoolId }, select: { id: true, firstName: true, lastName: true, admissionNumber: true } });
    return student ? { id: student.id, name: `${student.firstName} ${student.lastName}`, admissionNumber: student.admissionNumber } : null;
  }
  private async invoiceRef(db: PrismaClient, schoolId: string, invoiceId: string | null) {
    if (!invoiceId) return null;
    const invoice = await db.invoice.findFirst({ where: { id: invoiceId, schoolId }, select: { id: true, status: true, totalDue: true, totalPaid: true } });
    return invoice ? { id: invoice.id, status: invoice.status, totalDueKobo: invoice.totalDue, totalPaidKobo: invoice.totalPaid, balanceKobo: invoice.totalDue - invoice.totalPaid } : null;
  }
  /** Full detail for the Finance transaction slideover, for every kind. */
  async transactionDetail(db: PrismaClient, args: { schoolId: string; type: CollectionTransactionType; id: string }): Promise<CollectionTransactionDetailDto> {
    const { schoolId, type, id } = args;
    const field = (label: string, value: string | null | undefined) => (value ? [{ label, value }] : []);
    const when = (label: string, value: Date | null | undefined) => (value ? [{ label, value: value.toISOString() }] : []);
    if (type === "PAYMENT" || type === "WALLET_TOPUP") {
      const payment = await db.payment.findFirst({ where: { id, schoolId } });
      if (!payment || (type === "WALLET_TOPUP") !== (payment.purpose === "WALLET")) throw new NotFoundError("TRANSACTION_NOT_FOUND", "Transaction not found.");
      const inbound = await db.collectionInboundCredit.findFirst({ where: { schoolId, paymentId: payment.id }, select: { id: true } });
      return { id: payment.id, type, occurredAt: (payment.paidAt ?? payment.createdAt).toISOString(),
        student: await this.studentRef(db, schoolId, payment.studentId), invoice: await this.invoiceRef(db, schoolId, payment.invoiceId),
        amountKobo: payment.amount, status: payment.status, reference: payment.reference, receiptNumber: payment.receiptNumber,
        paymentId: payment.id, canResolve: false,
        details: [...field("Method", payment.method.replace(/_/g, " ")), ...field("Purpose", payment.purpose === "WALLET" ? "Wallet top-up" : "Invoice payment"), ...field("Provider reference", payment.paystackReference), ...when("Paid at", payment.paidAt), ...when("Recorded at", payment.createdAt)],
        related: inbound ? [{ label: "Bank credit", type: "INBOUND_CREDIT" as const, id: inbound.id }] : [] };
    }
    if (type === "BANK_CLAIM") {
      const claim = await db.bankTransferClaim.findFirst({ where: { id, schoolId } });
      if (!claim) throw new NotFoundError("TRANSACTION_NOT_FOUND", "Transaction not found.");
      const payment = claim.paymentId ? await db.payment.findFirst({ where: { id: claim.paymentId, schoolId }, select: { id: true, receiptNumber: true, invoiceId: true } }) : null;
      return { id: claim.id, type, occurredAt: claim.createdAt.toISOString(),
        student: await this.studentRef(db, schoolId, claim.studentId), invoice: await this.invoiceRef(db, schoolId, claim.invoiceId ?? payment?.invoiceId ?? null),
        amountKobo: claim.claimedKobo, status: claim.status, reference: claim.bankReference,
        receiptNumber: payment?.receiptNumber ?? null, paymentId: payment?.id ?? null, canResolve: false,
        details: [...field("Bank transaction ID", claim.bankTxnId), ...field("Decision note", claim.decisionNote), ...field("Reject reason", claim.rejectReason), ...when("Transferred at", claim.transferredAt), ...when("Decided at", claim.decidedAt), ...when("Claimed at", claim.createdAt)],
        related: payment ? [{ label: "Payment", type: "PAYMENT" as const, id: payment.id }] : [] };
    }
    if (type === "REFUND") {
      const refund = await db.refund.findFirst({ where: { id, schoolId }, include: { payment: { select: { id: true, studentId: true, invoiceId: true, purpose: true } } } });
      if (!refund) throw new NotFoundError("TRANSACTION_NOT_FOUND", "Transaction not found.");
      return { id: refund.id, type, occurredAt: refund.createdAt.toISOString(),
        student: await this.studentRef(db, schoolId, refund.payment.studentId), invoice: await this.invoiceRef(db, schoolId, refund.payment.invoiceId),
        amountKobo: -refund.amount, status: refund.status, reference: refund.paystackRefundRef,
        receiptNumber: null, paymentId: null, canResolve: false,
        details: [...field("Reason", refund.reason), ...when("Requested at", refund.createdAt)],
        related: [{ label: "Original payment", type: refund.payment.purpose === "WALLET" ? "WALLET_TOPUP" as const : "PAYMENT" as const, id: refund.payment.id }] };
    }
    const credit = await db.collectionInboundCredit.findFirst({ where: { id, schoolId } });
    if (!credit) throw new NotFoundError("TRANSACTION_NOT_FOUND", "Transaction not found.");
    const payment = credit.paymentId ? await db.payment.findFirst({ where: { id: credit.paymentId, schoolId }, select: { id: true, receiptNumber: true } }) : null;
    return { id: credit.id, type, occurredAt: credit.creditedAt.toISOString(),
      student: await this.studentRef(db, schoolId, credit.studentId), invoice: null,
      amountKobo: credit.amountKobo, status: credit.status, reference: credit.bankReference,
      receiptNumber: payment?.receiptNumber ?? null, paymentId: payment?.id ?? null,
      canResolve: !credit.paymentId && (credit.status === "UNMATCHED" || credit.status === "MATCHED"),
      details: [...field("Payer", credit.payerName), ...field("Narration", credit.narration), ...field("Reference in narration", credit.parsedReference), ...field("Resolution note", credit.resolutionNote), ...when("Credited at", credit.creditedAt), ...when("Resolved at", credit.resolvedAt)],
      related: payment ? [{ label: "Wallet top-up", type: "WALLET_TOPUP" as const, id: payment.id }] : [] };
  }

  toCsv(data: CollectionTransactionsDto): string {
    // Spreadsheet formula injection: a text cell starting with = + - @ (or
    // a tab/CR smuggling one past a naive check) is executed as a formula
    // when the export is opened. Prefix such cells with an apostrophe so
    // they render as text. Numbers (amount_kobo) are left untouched.
    const esc = (v: string | number | null) => {
      const text = typeof v === "string" && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v ?? "");
      return `"${text.replace(/"/g, '""')}"`;
    };
    return ["type,status,student,admission,amount_kobo,reference,receipt,occurred_at",
      ...data.rows.map((r) => [r.type, r.status, r.studentName, r.admissionNumber, r.amountKobo, r.reference, r.receiptNumber, r.occurredAt].map(esc).join(","))].join("\n");
  }
}
