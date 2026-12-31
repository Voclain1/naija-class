import { Injectable, Optional } from "@nestjs/common";

import { Prisma, withGuardian, withTenant, type PrismaClient } from "@school-kit/db";
import {
  buildCollectionReference, InternalError,
  INVOICE_STATUSES_HIDDEN_FROM_FAMILIES,
  type InvoiceLineItemDto,
  type InvoiceStatus,
  type PortalInvoiceDto,
  type PortalInvoiceListResponse,
  type PortalInvoiceTermRefDto,
  type PortalReceiptEntryDto,
} from "@school-kit/types";

import { allocateSchedule } from "../payments/installment-progress.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service.js";
import { deriveReceiptState } from "../payments/receipt-state.js";
import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context";
import { settlementForStudent } from "../bank-transfers/settlement-routing.js";

// Invoice.termId is a plain FK, no Prisma relation (see schema.prisma's own
// comment on the column) — same reason InvoiceGenerationService.fetchTerm
// queries Term separately rather than via an `include`. Batched here
// (one extra query total, not one per invoice) since a student can have
// multiple invoices across terms.
const TERM_SELECT = {
  id: true,
  name: true,
  sequence: true,
} satisfies Prisma.TermSelect;

async function loadTermsByIds(
  db: PrismaClient,
  termIds: string[],
): Promise<Map<string, PortalInvoiceTermRefDto>> {
  if (termIds.length === 0) return new Map();
  const rows = await db.term.findMany({
    where: { id: { in: termIds } },
    select: TERM_SELECT,
  });
  return new Map(rows.map((t) => [t.id, t]));
}

const INVOICE_SELECT = {
  id: true,
  studentId: true,
  termId: true,
  sequence: true,
  status: true,
  items: true,
  totalAmount: true,
  totalDiscount: true,
  totalDue: true,
  totalPaid: true,
  payments: {
    where: { status: { in: ["SUCCESS", "REVERSED"] }, installmentId: { not: null } },
    select: { id: true, installmentId: true, amount: true, allocatedKobo: true, status: true, paidAt: true, receiptNumber: true },
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
  },
  paymentPlans: { select: {
    installments: {
      orderBy: [{ dueDate: "asc" }, { id: "asc" }],
      select: { id: true, amount: true, dueDate: true },
    },
  } },
  dueDate: true,
  issuedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.InvoiceSelect;

type InvoiceRow = Prisma.InvoiceGetPayload<{ select: typeof INVOICE_SELECT }>;

function toPortalInvoiceDto(row: InvoiceRow, term: PortalInvoiceTermRefDto): PortalInvoiceDto {
  const schedule = row.paymentPlans[0]?.installments;
  const progress = schedule && allocateSchedule(schedule, row.totalPaid, row.payments?.filter(({ status }) => status === "SUCCESS") ?? []);
  return {
    id: row.id,
    studentId: row.studentId,
    term,
    supplementary: row.sequence > 0,
    status: row.status as InvoiceStatus,
    items: row.items as unknown as InvoiceLineItemDto[],
    totalAmount: row.totalAmount,
    totalDiscount: row.totalDiscount,
    totalDue: row.totalDue,
    totalPaid: row.totalPaid,
    ...(schedule && progress && { installments: schedule.map(({ id, amount, dueDate }, index) => ({
      id, amount, dueDate: dueDate.toISOString().slice(0, 10), amountPaid: progress[index]!.amountPaid, outstanding: progress[index]!.outstanding,
      paymentHistory: (row.payments ?? []).flatMap((payment) => payment.installmentId === id
        ? [{
            id: payment.id,
            allocatedKobo: payment.allocatedKobo ?? payment.amount,
            status: payment.status === "REVERSED" ? "REVERSED" as const : "SUCCESS" as const,
            paidAt: payment.paidAt,
            receiptNumber: payment.receiptNumber,
          }]
        : []),
    })) }),
    dueDate: row.dueDate ? row.dueDate.toISOString().slice(0, 10) : null,
    issuedAt: row.issuedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class PortalInvoicesService {
  constructor(
    // Wallet visibility in the guardian payload. Optional for
    // direct-construction specs; absent reads as wallet off.
    @Optional() private readonly features?: FeatureSwitchesService,
  ) {}

  // GET /portal/students/:id/invoices — family-visible invoices for one child, most
  // recent first. Same withTenant + withGuardian() composition as
  // PortalStudentsService.findById (Slice 3) — a caller-supplied studentId
  // path param always needs the explicit check, unlike a query filtered by
  // guardianId (see PortalStudentsService.list's own comment on that
  // distinction).
  //
  // No separate "fee structure" endpoint — each invoice's `items` array IS
  // the fee structure as applied to this student for that term. See this
  // slice's plan-first §2.
  async listForStudent(
    guardianCtx: GuardianAuthContext,
    studentId: string,
  ): Promise<PortalInvoiceListResponse> {
    return withTenant(guardianCtx.schoolId, (db) =>
      withGuardian(guardianCtx.guardianId, studentId, db, async (db2) =>
        // Receipt metadata and pending-claim counts are for GUARDIANS (and the native app that signs in as one):
        // the receipt PDF endpoint is guardian-authorised, so the student portal's list does not carry them.
        this.withReceipts(db2, guardianCtx.schoolId, await this.listForStudentInTenant(db2, studentId), studentId),
      ),
    );
  }

  // v1.2 (docs/direct-bank-transfer-api.md §15): every confirmed payment on each invoice with where its receipt
  // stands, so whole-invoice payments (not only instalments) and the app can show and download receipts.
  private async withReceipts(
    db: PrismaClient,
    schoolId: string,
    list: PortalInvoiceListResponse,
    studentId: string,
  ): Promise<PortalInvoiceListResponse> {
    const invoiceIds = list.data.map((i) => i.id);
    const withdrawn = await db.invoice.findMany({
      where: { schoolId, studentId, status: "CANCELLED" },
      select: { id: true },
    });

    const [payments, pending, creditEntries] = await Promise.all([
      db.payment.findMany({
        where: {
          schoolId, status: { in: ["SUCCESS", "REVERSED"] }, purpose: "INVOICE",
          OR: [
            { invoiceId: { in: invoiceIds } },
            { invoice: { schoolId, studentId, status: "CANCELLED" } },
          ],
        },
        orderBy: [{ paidAt: "desc" }, { id: "desc" }],
        select: {
          id: true, invoiceId: true, method: true, amount: true, allocatedKobo: true, status: true, paidAt: true,
          receiptNumber: true, receiptUrl: true, receiptAttempts: true, receiptLastErrorClass: true,
        },
      }),
      db.bankTransferClaim.groupBy({
        by: ["invoiceId"],
        where: { schoolId, studentId, status: "PENDING", invoiceId: { in: [...invoiceIds, ...withdrawn.map(({ id }) => id)] } },
        _count: { _all: true },
      }),
      // Student credit held for this child (guardians only — this method is
      // never on the student-portal path). Readable flag-off.
      db.studentCreditEntry.findMany({
        where: { schoolId, studentId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 50,
        select: { id: true, kind: true, amountKobo: true, targetInvoiceId: true, sourcePaymentId: true, reference: true, createdAt: true },
      }),
    ]);
    const creditBalanceKobo = creditEntries.length
      ? (await db.studentCreditEntry.aggregate({
          where: { schoolId, studentId }, _sum: { amountKobo: true },
        }))._sum.amountKobo ?? 0
      : 0;
    // Student wallet state for the guardian card + top-up CTA. Balance is
    // the ledger sum even with no entries in the last 50 (and even while
    // the switch is off — held money stays visible). paymentPreference is
    // the school's stored wallet PR1 setting; the portal orders its calls
    // to action by this value.
    const school = await db.school.findUnique({
      where: { id: schoolId },
      select: { name: true, slug: true, bankName: true, bankAccountName: true, bankAccountNumber: true, bankDetailsEnabled: true, featureSwitches: true, paystackPaymentsEnabled: true, paystackSubaccountCode: true, studentWalletPaymentPreference: true },
    });
    const walletEnabled = this.features?.isOnFromStored("student-credit", school?.featureSwitches) ?? false;
    const walletBalanceKobo = creditEntries.length
      ? creditBalanceKobo
      : (await db.studentCreditEntry.aggregate({
          where: { schoolId, studentId }, _sum: { amountKobo: true },
        }))._sum.amountKobo ?? 0;
    const paymentPreference: "INVOICE_FIRST" | "WALLET_FIRST" | "PARENT_CHOOSES" =
      school?.studentWalletPaymentPreference === "WALLET_FIRST" ||
      school?.studentWalletPaymentPreference === "PARENT_CHOOSES"
        ? school.studentWalletPaymentPreference
        : "INVOICE_FIRST";
    const studentRow = await db.student.findFirst({ where: { id: studentId, schoolId },
      select: { firstName: true, lastName: true, admissionNumber: true } });
    const routed = await settlementForStudent(db, schoolId, studentId);
    const wallet = {
      ...(studentRow && school ? {
        collectionReference: buildCollectionReference({ schoolSlug: school.slug, schoolName: school.name,
          admissionNumber: studentRow.admissionNumber, firstName: studentRow.firstName, lastName: studentRow.lastName }),
        collectionDisplayName: `${school.name} / ${studentRow.firstName} ${studentRow.lastName} (${studentRow.admissionNumber})`,
        settlement: routed.transfer.bankDetailsEnabled && routed.transfer.bankName?.trim() && routed.transfer.bankAccountName?.trim() && routed.transfer.bankAccountNumber?.trim()
          ? { bankName: routed.transfer.bankName, accountName: routed.transfer.bankAccountName, accountNumber: routed.transfer.bankAccountNumber } : null,
      } : {}),
      enabled: walletEnabled,
      topUpAvailable: walletEnabled && routed.paystack.enabled && !!routed.paystack.subaccountCode,
      balanceKobo: walletBalanceKobo,
      paymentPreference,
    };
    const grantedRows = payments.length
      ? await db.studentCreditEntry.groupBy({
          by: ["sourcePaymentId"],
          where: {
            schoolId, kind: { in: ["GRANT", "REVERSE_GRANT"] },
            sourcePaymentId: { in: payments.map((payment) => payment.id) },
          },
          _sum: { amountKobo: true },
        })
      : [];
    const grantedByPayment = new Map(
      grantedRows.filter((row) => row.sourcePaymentId).map((row) => [row.sourcePaymentId!, row._sum.amountKobo ?? 0]),
    );
    const pendingBy = new Map(pending.map((p) => [p.invoiceId, p._count._all]));
    const visible = new Set(invoiceIds);
    const toReceipt = (p: (typeof payments)[number]): PortalReceiptEntryDto => {
      const state = deriveReceiptState(p);
      const applied = p.allocatedKobo ?? p.amount;
      const creditGrantedKobo = Math.max(0, grantedByPayment.get(p.id) ?? 0);
      return {
        ...state,
        paymentId: p.id,
        method: p.method,
        amountKobo: p.amount,
        appliedKobo: applied,
        unappliedKobo: Math.max(0, p.amount - applied - creditGrantedKobo),
        ...(creditGrantedKobo > 0 ? { creditGrantedKobo } : {}),
        paidAt: p.paidAt ? p.paidAt.toISOString() : null,
        receiptAvailable: state.receiptStatus === "ISSUED",
      };
    };
    const history = payments.filter((p) => !p.invoiceId || !visible.has(p.invoiceId)).map(toReceipt);
    const withdrawnPendingTransferCount = pending.reduce(
      (count, row) => visible.has(row.invoiceId) ? count : count + row._count._all,
      0,
    );
    return {
      data: list.data.map((inv) => ({
        ...inv,
        pendingBankTransferClaims: pendingBy.get(inv.id) ?? 0,
        receipts: payments.filter((p) => p.invoiceId === inv.id).map(toReceipt),
      })),
      ...(creditEntries.length > 0 ? {
        creditBalanceKobo,
        creditEntries: creditEntries.map(({ sourcePaymentId: _sourcePaymentId, reference, ...entry }) => ({
          ...entry,
          ...(reference.startsWith("wallet-topup:") ? { walletTopUp: true } : {}),
        })),
      } : {}),
      wallet,
      ...(history.length > 0 ? { historicalReceipts: history } : {}),
      ...(withdrawnPendingTransferCount > 0 ? { withdrawnPendingTransferCount } : {}),
    };
  }

  // The query itself, with NO authorization of its own — the caller has
  // already established which student it may ask about.
  //
  // Shared deliberately, mirroring ReleasedResultsService: a guardian gets
  // here after withGuardian() has checked the link, and a student gets here
  // with an id that came from their own session and can name nobody else.
  // Two copies of this query would be two places for the fee figures a family
  // sees to drift apart from each other.
  async listForStudentInTenant(
    db: PrismaClient,
    studentId: string,
  ): Promise<PortalInvoiceListResponse> {
    const rows = await db.invoice.findMany({
      where: { studentId, archivedAt: null, status: { notIn: [...INVOICE_STATUSES_HIDDEN_FROM_FAMILIES] } },
      orderBy: { createdAt: "desc" },
      select: INVOICE_SELECT,
    });

    const terms = await loadTermsByIds(db, [...new Set(rows.map((r) => r.termId))]);

    return {
      data: rows.map((row) => {
        const term = terms.get(row.termId);
        // Every invoice's termId is validated against a real Term row at
        // issue time (InvoiceGenerationService.fetchTerm) — this is
        // unreachable in practice, guarded rather than asserted with `!` for
        // the same reason PortalStudentsService.findById's own
        // impossible-branch comment gives.
        if (!term) {
          throw new InternalError(`Invoice ${row.id} references a missing term ${row.termId}.`);
        }
        return toPortalInvoiceDto(row, term);
      }),
    };
  }
}
