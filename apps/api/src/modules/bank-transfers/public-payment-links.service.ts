import { createHash, randomBytes } from "node:crypto";

import { Injectable } from "@nestjs/common";

import { withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  type CreatePublicPaymentLinkInput,
  type ParentBankTransferCheckoutDto,
  type ParentBankTransferClaimDto,
  type PublicBankTransferCheckoutDto,
  type PublicBankTransferClaimDto,
  type PublicPaymentLinkCreatedDto,
  type PublicPaymentLinkDto,
  type PublicPaymentPageDto,
  type SubmitBankTransferClaimInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { parentSiteUrl } from "../../common/school-site-url.js";
import { ReceiptPdfService } from "../payments/receipt-pdf.service.js";
import { BankTransferParentService, type PayerScope, type ProofUpload } from "./bank-transfer-parent.service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const TOUCH_EVERY_MS = 5 * 60_000;

interface RequestContext {
  ipAddress: string | null;
}

interface LiveLink {
  id: string;
  schoolId: string;
  invoiceId: string;
  installmentId: string | null;
  studentId: string;
  expiresAt: Date;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** "<schoolId>.<secret>" → its parts, or null for anything that is not that shape. */
function parseToken(token: string): { schoolId: string; secret: string } | null {
  const dot = token.indexOf(".");
  if (dot !== 36 || token.length !== 36 + 1 + 43) return null;
  const schoolId = token.slice(0, 36);
  const secret = token.slice(37);
  return UUID_RE.test(schoolId) && SECRET_RE.test(secret) ? { schoolId, secret } : null;
}

// Public payment links (issue #577, release hardening). A link is a capability:
// whoever holds the URL may see what one invoice (or one instalment) needs, pick
// a way to pay, claim a bank transfer and download the receipt of what THEY
// claimed through it. Nothing else. The token is "<schoolId>.<43 random chars>";
// only its SHA-256 is stored, so a database read cannot recreate a link, and the
// school id in the clear lets the lookup run under that school's own row-level
// security with no SECURITY DEFINER function.
@Injectable()
export class PublicPaymentLinksService {
  constructor(
    private readonly parent: BankTransferParentService,
    private readonly receipts: ReceiptPdfService,
  ) {}

  // ─── Staff: issue, list, revoke ───────────────────────────────────────────

  async create(
    authCtx: AuthContext,
    invoiceId: string,
    input: CreatePublicPaymentLinkInput,
    reqCtx: RequestContext,
  ): Promise<PublicPaymentLinkCreatedDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    const secret = randomBytes(32).toString("base64url");
    const token = `${authCtx.schoolId}.${secret}`;
    const expiresAt = new Date(Date.now() + input.validityDays * 86_400_000);

    const { id, slug } = await withTenant(authCtx.schoolId, async (db) => {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true, studentId: true, status: true, totalDue: true, totalPaid: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found.");
      if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.status === "REFUNDED") {
        throw new ConflictError("INVOICE_NOT_PAYABLE", `Invoice cannot accept payments in status ${invoice.status}.`);
      }
      if (invoice.status === "PAID" || invoice.totalPaid >= invoice.totalDue) {
        throw new ConflictError("INVOICE_ALREADY_PAID", "This invoice is already fully paid.");
      }
      if (input.installmentId) {
        const inst = await db.paymentPlanInstallment.findFirst({
          where: { id: input.installmentId, schoolId: authCtx.schoolId, plan: { invoiceId } },
          select: { id: true },
        });
        if (!inst) throw new NotFoundError("Instalment not found.");
      }
      const created = await db.publicPaymentLink.create({
        data: {
          schoolId: authCtx.schoolId,
          invoiceId,
          installmentId: input.installmentId ?? null,
          studentId: invoice.studentId,
          tokenHash: hashToken(token),
          createdBy: authCtx.userId,
          expiresAt,
        },
        select: { id: true },
      });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "public-payment-link.create",
          entityType: "public_payment_link",
          entityId: created.id,
          ipAddress: reqCtx.ipAddress,
          // The token itself is never logged.
          metadata: { invoiceId, installmentId: input.installmentId ?? null, validityDays: input.validityDays },
        },
      });
      const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { slug: true } });
      return { id: created.id, slug: school.slug };
    });
    return {
      id,
      url: parentSiteUrl(slug, `/pay/${token}`),
      token,
      installmentId: input.installmentId ?? null,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async list(authCtx: AuthContext, invoiceId: string): Promise<PublicPaymentLinkDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.publicPaymentLink.findMany({
        where: { schoolId: authCtx.schoolId, invoiceId },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      return rows.map(toLinkDto);
    });
  }

  async revoke(authCtx: AuthContext, linkId: string, reqCtx: RequestContext): Promise<PublicPaymentLinkDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "bursar"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.publicPaymentLink.findUnique({ where: { id: linkId } });
      if (!row || row.schoolId !== authCtx.schoolId) throw new NotFoundError("Link not found.");
      const updated = row.revokedAt
        ? row
        : await db.publicPaymentLink.update({ where: { id: linkId }, data: { revokedAt: new Date() } });
      if (!row.revokedAt) {
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: "public-payment-link.revoke",
            entityType: "public_payment_link",
            entityId: linkId,
            ipAddress: reqCtx.ipAddress,
            metadata: { invoiceId: row.invoiceId },
          },
        });
      }
      return toLinkDto(updated);
    });
  }

  // ─── Public ───────────────────────────────────────────────────────────────

  /** Token → live link. Malformed/unknown = 404; expired or revoked = 410. */
  async resolve(token: string): Promise<LiveLink> {
    const parts = parseToken(token);
    if (!parts) throw new NotFoundError("Not found.");
    const link = await withTenant(parts.schoolId, async (db) => {
      const row = await db.publicPaymentLink.findUnique({ where: { tokenHash: hashToken(token) } });
      if (!row || row.schoolId !== parts.schoolId) return null;
      // last_used_at is a courtesy for staff; at most one write per five minutes.
      if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
        await db.publicPaymentLink.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
      }
      return row;
    });
    if (!link) throw new NotFoundError("Not found.");
    assertLive(link);
    return link;
  }

  private scope(link: LiveLink): PayerScope {
    // Re-validated inside every transaction: a link revoked a millisecond ago
    // stops the very next action.
    const live = async (db: PrismaClient) => {
      const row = await db.publicPaymentLink.findUnique({ where: { id: link.id } });
      if (!row || row.schoolId !== link.schoolId) throw new NotFoundError("Not found.");
      assertLive(row);
    };
    return {
      schoolId: link.schoolId,
      guardianId: null,
      publicLinkId: link.id,
      submitterRef: `l:${link.id}`,
      lockedInstallmentId: link.installmentId ?? undefined,
      authorizeInvoice: async (db, studentId, invoiceId) => {
        if (studentId !== link.studentId || invoiceId !== link.invoiceId) throw new NotFoundError("Not found.");
        await live(db);
      },
      authorizeRow: async (db, row) => {
        if (row.publicLinkId !== link.id || row.studentId !== link.studentId) throw new NotFoundError("Not found.");
        await live(db);
      },
    };
  }

  async page(token: string): Promise<PublicPaymentPageDto> {
    const link = await this.resolve(token);
    const scope = this.scope(link);
    const page = await this.parent.pageFor(scope, link.studentId, link.invoiceId);
    const extra = await withTenant(link.schoolId, async (db) => {
      const [school, student, invoice, paystack] = await Promise.all([
        db.school.findUniqueOrThrow({ where: { id: link.schoolId }, select: { name: true } }),
        db.student.findUnique({ where: { id: link.studentId }, select: { firstName: true, lastName: true } }),
        db.invoice
          .findUnique({ where: { id: link.invoiceId }, select: { termId: true } })
          .then((inv) =>
            inv
              ? db.term.findUnique({ where: { id: inv.termId }, select: { name: true, academicYear: { select: { label: true } } } })
              : null,
          ),
        db.paymentLink.findFirst({
          where: {
            schoolId: link.schoolId,
            invoiceId: link.invoiceId,
            installmentId: link.installmentId,
            status: "LIVE",
            hostedUrl: { not: null },
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { hostedUrl: true },
          orderBy: { createdAt: "desc" },
        }),
      ]);
      return { school, student, invoice, paystack };
    });
    const name = extra.student
      ? `${extra.student.firstName} ${extra.student.lastName.slice(0, 1)}.`.trim()
      : "Student";
    const term = extra.invoice;
    const paystackUrl = page.invoiceState === "PAYABLE" ? (extra.paystack?.hostedUrl ?? null) : null;
    return {
      schoolName: extra.school.name,
      studentDisplayName: name,
      termLabel: term ? `${term.name} ${term.academicYear.label}` : null,
      invoiceState: page.invoiceState,
      expiresAt: link.expiresAt.toISOString(),
      targets: page.targets,
      methods: {
        bankTransfer: { available: page.available && page.invoiceState === "PAYABLE", unavailableReason: page.unavailableReason },
        paystack: { available: paystackUrl !== null, url: paystackUrl },
      },
      openCheckout: page.openCheckout ? publicCheckout(page.openCheckout) : null,
      supersededCheckout: page.supersededCheckout,
      claims: page.claims.map(publicClaim),
    };
  }

  async checkout(token: string, installmentId: string | null, reqCtx: RequestContext): Promise<PublicBankTransferCheckoutDto> {
    const link = await this.resolve(token);
    // A link for one instalment can only target that instalment.
    const target = link.installmentId ?? installmentId;
    if (link.installmentId && installmentId !== null && installmentId !== link.installmentId) {
      throw new NotFoundError("Instalment not found.");
    }
    const dto = await this.parent.createCheckoutFor(this.scope(link), link.studentId, link.invoiceId, target, reqCtx);
    return publicCheckout(dto);
  }

  async submit(
    token: string,
    checkoutId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    key: string | undefined,
    reqCtx: RequestContext,
  ): Promise<{ claim: PublicBankTransferClaimDto; replayed: boolean }> {
    const link = await this.resolve(token);
    const out = await this.parent.submitClaimFor(this.scope(link), checkoutId, input, proof, key, reqCtx);
    return { claim: publicClaim(out.claim), replayed: out.replayed };
  }

  async resubmit(
    token: string,
    claimId: string,
    input: SubmitBankTransferClaimInput,
    proof: ProofUpload | undefined,
    key: string | undefined,
    reqCtx: RequestContext,
  ): Promise<{ claim: PublicBankTransferClaimDto; replayed: boolean }> {
    const link = await this.resolve(token);
    const out = await this.parent.resubmitFor(this.scope(link), claimId, input, proof, key, reqCtx);
    return { claim: publicClaim(out.claim), replayed: out.replayed };
  }

  async claim(token: string, claimId: string): Promise<PublicBankTransferClaimDto> {
    const link = await this.resolve(token);
    return publicClaim(await this.parent.getClaimFor(this.scope(link), claimId));
  }

  /** Receipt of an APPROVED claim made through THIS link, whose payment still stands. */
  async receipt(token: string, claimId: string): Promise<{ filename: string; pdf: Buffer }> {
    const link = await this.resolve(token);
    const claim = await withTenant(link.schoolId, async (db) => {
      await this.scope(link).authorizeRow(db, { studentId: link.studentId, publicLinkId: link.id });
      return db.bankTransferClaim.findFirst({
        where: { id: claimId, schoolId: link.schoolId, publicLinkId: link.id, status: "APPROVED" },
        select: { paymentId: true, studentId: true },
      });
    });
    if (!claim?.paymentId) throw new NotFoundError("Receipt not found.");
    return this.receipts.render(link.schoolId, claim.paymentId, { studentId: claim.studentId });
  }
}

function assertLive(link: { expiresAt: Date; revokedAt: Date | null }): void {
  if (link.revokedAt || link.expiresAt.getTime() <= Date.now()) {
    throw new GoneError("PAYMENT_LINK_EXPIRED", "This payment link is no longer valid. Ask the school for a new one.");
  }
}

function toLinkDto(row: {
  id: string;
  installmentId: string | null;
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}): PublicPaymentLinkDto {
  return {
    id: row.id,
    installmentId: row.installmentId,
    status: row.revokedAt ? "REVOKED" : row.expiresAt.getTime() <= Date.now() ? "EXPIRED" : "ACTIVE",
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
  };
}

function publicCheckout(dto: ParentBankTransferCheckoutDto): PublicBankTransferCheckoutDto {
  const { invoiceId: _invoiceId, ...rest } = dto;
  return rest;
}
function publicClaim(dto: ParentBankTransferClaimDto): PublicBankTransferClaimDto {
  // Public links see neither the invoice id nor the payment id: their receipt is
  // fetched by claim id, scoped to the link.
  const { invoiceId: _invoiceId, paymentId: _paymentId, ...rest } = dto;
  return rest;
}
