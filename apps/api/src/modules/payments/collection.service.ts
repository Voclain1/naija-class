import { Injectable } from "@nestjs/common";

import type { PrismaClient } from "@school-kit/db";
import {
  buildCollectionReference, NotFoundError, parseCollectionReference,
  type CollectionIdentityDto, type CollectionTransactionsDto,
  type RecordInboundCreditInput,
} from "@school-kit/types";

import { StudentCreditService } from "./student-credit.service.js";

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
    const settlement = school.bankDetailsEnabled && school.bankName?.trim()
      && school.bankAccountName?.trim() && school.bankAccountNumber?.trim()
      ? { bankName: school.bankName, accountName: school.bankAccountName, accountNumber: school.bankAccountNumber }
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

  /** Record a credit seen on the school statement. Idempotent on bankReference. */
  async recordInbound(db: PrismaClient, args: {
    schoolId: string; actorUserId: string; input: RecordInboundCreditInput;
  }) {
    const existing = await db.collectionInboundCredit.findUnique({
      where: { schoolId_bankReference: { schoolId: args.schoolId, bankReference: args.input.bankReference } } });
    if (existing) return { credit: existing, duplicate: true };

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
      status: studentId ? "MATCHED" : "UNMATCHED",
      amountKobo: args.input.amountKobo, narration: args.input.narration,
      parsedReference: parsed?.reference ?? null, payerName: args.input.payerName,
      bankReference: args.input.bankReference, creditedAt: new Date(args.input.creditedAt),
      createdBy: args.actorUserId } });
    if (studentId) await this.grant(db, args.schoolId, args.actorUserId, credit.id);
    return { credit: await db.collectionInboundCredit.findUniqueOrThrow({ where: { id: credit.id } }), duplicate: false };
  }

  async resolveInbound(db: PrismaClient, args: {
    schoolId: string; actorUserId: string; creditId: string; studentId: string; reason: string;
  }) {
    const credit = await db.collectionInboundCredit.findFirst({
      where: { id: args.creditId, schoolId: args.schoolId } });
    if (!credit) throw new NotFoundError("INBOUND_CREDIT_NOT_FOUND", "Inbound credit not found.");
    if (credit.status === "MATCHED") return credit;
    await db.collectionInboundCredit.update({ where: { id: credit.id }, data: {
      studentId: args.studentId, status: "MATCHED", resolvedBy: args.actorUserId,
      resolvedAt: new Date(), resolutionNote: args.reason } });
    await this.grant(db, args.schoolId, args.actorUserId, credit.id);
    return db.collectionInboundCredit.findUniqueOrThrow({ where: { id: credit.id } });
  }

  private async grant(db: PrismaClient, schoolId: string, actorUserId: string, creditId: string) {
    const credit = await db.collectionInboundCredit.findUniqueOrThrow({ where: { id: creditId } });
    if (!credit.studentId || credit.paymentId) return;
    const payment = await db.payment.create({ data: {
      schoolId, studentId: credit.studentId, invoiceId: null, purpose: "WALLET",
      amount: credit.amountKobo, allocatedKobo: 0, method: "BANK_TRANSFER",
      status: "SUCCESS", reference: credit.parsedReference ?? credit.bankReference,
      recordedBy: actorUserId, paidAt: credit.creditedAt,
      idempotencyKey: `collection-inbound:${credit.id}` } });
    await this.credit.grantWalletTopUp(db, {
      schoolId, studentId: credit.studentId, paymentId: payment.id,
      amountKobo: credit.amountKobo, actorUserId });
    await db.collectionInboundCredit.update({ where: { id: credit.id }, data: { paymentId: payment.id } });
    await db.auditLog.create({ data: {
      schoolId, userId: actorUserId, action: "collection.inbound-matched",
      entityType: "CollectionInboundCredit", entityId: credit.id,
      metadata: { studentId: credit.studentId, amountKobo: credit.amountKobo, paymentId: payment.id } } });
  }

  async transactions(db: PrismaClient, schoolId: string, take = 200): Promise<CollectionTransactionsDto> {
    const [payments, claims, refunds, inbound] = await Promise.all([
      db.payment.findMany({ where: { schoolId }, orderBy: { createdAt: "desc" }, take,
        select: { id: true, studentId: true, amount: true, status: true, purpose: true,
          reference: true, paystackReference: true, receiptNumber: true, paidAt: true, createdAt: true } }),
      db.bankTransferClaim.findMany({ where: { schoolId }, orderBy: { createdAt: "desc" }, take,
        select: { id: true, studentId: true, claimedKobo: true, status: true, bankReference: true, createdAt: true } }),
      db.refund.findMany({ where: { schoolId }, orderBy: { createdAt: "desc" }, take,
        select: { id: true, amount: true, status: true, createdAt: true, payment: { select: { studentId: true } } } }),
      db.collectionInboundCredit.findMany({ where: { schoolId }, orderBy: { createdAt: "desc" }, take }),
    ]);
    const studentIds = [...new Set([...payments, ...claims].map((r) => r.studentId))];
    const students = await db.student.findMany({ where: { schoolId, id: { in: studentIds } },
      select: { id: true, firstName: true, lastName: true, admissionNumber: true } });
    const byId = new Map(students.map((s) => [s.id, s]));
    const name = (id: string | null) => id && byId.has(id) ? `${byId.get(id)!.firstName} ${byId.get(id)!.lastName}` : null;
    const adm = (id: string | null) => id ? byId.get(id)?.admissionNumber ?? null : null;
    const rows: CollectionTransactionsDto["rows"] = [
      ...payments.map((p) => ({ id: p.id, type: p.purpose === "WALLET" ? "WALLET_TOPUP" as const : "PAYMENT" as const,
        status: p.status, studentId: p.studentId, studentName: name(p.studentId), admissionNumber: adm(p.studentId),
        amountKobo: p.amount, reference: p.reference ?? p.paystackReference, receiptNumber: p.receiptNumber,
        occurredAt: (p.paidAt ?? p.createdAt).toISOString() })),
      ...claims.map((c) => ({ id: c.id, type: "BANK_CLAIM" as const, status: c.status, studentId: c.studentId,
        studentName: name(c.studentId), admissionNumber: adm(c.studentId), amountKobo: c.claimedKobo,
        reference: c.bankReference, receiptNumber: null, occurredAt: c.createdAt.toISOString() })),
      ...refunds.map((r) => ({ id: r.id, type: "REFUND" as const, status: r.status, studentId: r.payment.studentId,
        studentName: name(r.payment.studentId), admissionNumber: adm(r.payment.studentId), amountKobo: -r.amount,
        reference: null, receiptNumber: null, occurredAt: r.createdAt.toISOString() })),
      ...inbound.filter((c) => c.status !== "MATCHED").map((c) => ({ id: c.id, type: "INBOUND_CREDIT" as const,
        status: c.status, studentId: c.studentId, studentName: name(c.studentId), admissionNumber: adm(c.studentId),
        amountKobo: c.amountKobo, reference: c.parsedReference ?? c.bankReference, receiptNumber: null,
        occurredAt: c.creditedAt.toISOString() })),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, take);
    const success = payments.filter((p) => p.status === "SUCCESS");
    return { rows, summary: {
      collectedKobo: success.reduce((s, p) => s + p.amount, 0),
      walletTopUpsKobo: success.filter((p) => p.purpose === "WALLET").reduce((s, p) => s + p.amount, 0),
      pendingClaims: claims.filter((c) => c.status === "PENDING").length,
      unmatchedCredits: inbound.filter((c) => c.status === "UNMATCHED").length,
      refundsKobo: refunds.filter((r) => r.status === "PROCESSED").reduce((s, r) => s + r.amount, 0) },
      reconciliation: {
        matchedKobo: inbound.filter((c) => c.status === "MATCHED").reduce((s, c) => s + c.amountKobo, 0),
        unmatchedKobo: inbound.filter((c) => c.status === "UNMATCHED").reduce((s, c) => s + c.amountKobo, 0),
        duplicateCredits: inbound.filter((c) => c.status === "DUPLICATE").length } };
  }

  toCsv(data: CollectionTransactionsDto): string {
    const esc = (v: string | number | null) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    return ["type,status,student,admission,amount_kobo,reference,receipt,occurred_at",
      ...data.rows.map((r) => [r.type, r.status, r.studentName, r.admissionNumber, r.amountKobo, r.reference, r.receiptNumber, r.occurredAt].map(esc).join(","))].join("\n");
  }
}
