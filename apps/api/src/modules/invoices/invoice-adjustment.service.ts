import { Injectable } from "@nestjs/common";
import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type DirectDiscountInvoiceInput,
  type InvoiceAdjustmentDto,
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf, userHoldsPermission } from "../../common/auth/role-check";
import { verifyPassword } from "../../common/auth/password";

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

const ADJUSTABLE = ["ISSUED", "PARTIALLY_PAID", "OVERDUE", "PAID"] as const;

export function recomputeInvoiceStatus(input: {
  totalDue: number;
  totalPaid: number;
  dueDate: Date | null;
  now?: Date;
}): "PAID" | "OVERDUE" | "PARTIALLY_PAID" | "ISSUED" {
  const now = input.now ?? new Date();
  if (input.totalDue <= input.totalPaid) return "PAID";
  if (input.dueDate && input.dueDate.getTime() < now.getTime()) return "OVERDUE";
  if (input.totalPaid > 0) return "PARTIALLY_PAID";
  return "ISSUED";
}

type AdjRow = {
  id: string; invoiceId: string; status: string; deltaKobo: number;
  reason: string; originalTotalDueKobo: number; resultingTotalDueKobo: number;
  makerId: string; checkerId: string | null; decisionNote: string | null;
  decidedAt: Date | null; reversedById: string | null;
  reversalReason: string | null; reversedAt: Date | null;
  createdAt: Date; updatedAt: Date;
};

@Injectable()
export class InvoiceAdjustmentService {
  private toDto(row: AdjRow, authCtx: AuthContext, canApprove: boolean): InvoiceAdjustmentDto {
    const notMaker = row.makerId !== authCtx.userId;
    const appliedDirectly = row.checkerId !== null && row.checkerId === row.makerId;
    const { idempotencyKey: _key, ...rest } = row as AdjRow & { idempotencyKey?: string | null };
    return {
      ...rest,
      status: row.status as InvoiceAdjustmentDto["status"],
      canDecide: canApprove && notMaker && row.status === "PENDING_APPROVAL",
      // The maker may reverse only their own DIRECT (owner/admin,
      // maker = checker) adjustment. A maker whose proposal someone else
      // approved — a bursar, typically — must not be offered the reverse
      // form: reverse() would refuse them, so canReverse must not promise it.
      canReverse: canApprove && row.status === "APPROVED" && (notMaker || appliedDirectly),
      appliedDirectly,
      isMaker: !notMaker,
    };
  }

  private async canApprove(authCtx: AuthContext): Promise<boolean> {
    return userHoldsPermission(authCtx, "invoice.adjust.approve");
  }

  async list(authCtx: AuthContext, invoiceId: string): Promise<InvoiceAdjustmentDto[]> {
    const canApprove = await this.canApprove(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await db.invoice.findFirst({
        where: { id: invoiceId, schoolId: authCtx.schoolId },
        select: { id: true },
      });
      if (!invoice) throw new NotFoundError("Invoice not found");
      const rows = await db.invoiceAdjustment.findMany({
        where: { schoolId: authCtx.schoolId, invoiceId },
        orderBy: { createdAt: "desc" },
      });
      return rows.map((r) => this.toDto(r, authCtx, canApprove));
    });
  }

  private async lockInvoice(db: TenantDb, authCtx: AuthContext, invoiceId: string) {
    const locked = await db.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM invoices
      WHERE id = ${invoiceId} AND school_id = ${authCtx.schoolId}
      FOR UPDATE`;
    if (!locked.length) throw new NotFoundError("Invoice not found");
    const invoice = await db.invoice.findFirst({ where: { id: invoiceId, schoolId: authCtx.schoolId } });
    if (!invoice) throw new NotFoundError("Invoice not found");
    return invoice;
  }

  private assertAdjustable(invoice: { status: string }) {
    if (!(ADJUSTABLE as readonly string[]).includes(invoice.status)) {
      throw new ConflictError(
        "INVOICE_NOT_ADJUSTABLE",
        `A ${invoice.status.toLowerCase()} invoice cannot be adjusted`,
      );
    }
  }

  private async audit(db: TenantDb, authCtx: AuthContext, ip: string | undefined,
    action: string, invoiceId: string, metadata: Record<string, string | number | null>) {
    await db.auditLog.create({ data: {
      schoolId: authCtx.schoolId, userId: authCtx.userId,
      ipAddress: ip ?? null, action, entityType: "invoice",
      entityId: invoiceId, metadata,
    } });
  }

  async propose(authCtx: AuthContext, invoiceId: string,
    input: { deltaKobo: number; reason: string }, ip?: string) {
    const canApprove = await this.canApprove(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await this.lockInvoice(db, authCtx, invoiceId);
      this.assertAdjustable(invoice);
      const resulting = invoice.totalDue + input.deltaKobo;
      if (resulting < 0) throw new ConflictError("ADJUSTMENT_BELOW_ZERO",
        "Adjustment would make the amount due negative");
      if (resulting < invoice.totalPaid) throw new ConflictError("ADJUSTMENT_BELOW_PAID",
        "Adjustment would reduce the amount due below what is already paid; use a refund or credit instead");
      const pending = await db.invoiceAdjustment.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, status: "PENDING_APPROVAL" },
        select: { id: true },
      });
      if (pending) throw new ConflictError("ADJUSTMENT_PENDING_EXISTS",
        "Another adjustment is already awaiting approval for this invoice");
      const row = await db.invoiceAdjustment.create({ data: {
        schoolId: authCtx.schoolId, invoiceId, deltaKobo: input.deltaKobo,
        reason: input.reason, originalTotalDueKobo: invoice.totalDue,
        resultingTotalDueKobo: resulting, makerId: authCtx.userId,
      } });
      await this.audit(db, authCtx, ip, "invoice.adjustment.proposed", invoiceId,
        { adjustmentId: row.id, deltaKobo: input.deltaKobo, reason: input.reason });
      return this.toDto(row, authCtx, canApprove);
    });
  }

  private async loadAdjustment(db: TenantDb, authCtx: AuthContext, invoiceId: string, adjustmentId: string) {
    const row = await db.invoiceAdjustment.findFirst({
      where: { id: adjustmentId, schoolId: authCtx.schoolId, invoiceId },
    });
    if (!row) throw new NotFoundError("Invoice adjustment not found");
    return row;
  }

  private assertChecker(authCtx: AuthContext, row: AdjRow) {
    if (row.makerId === authCtx.userId) {
      throw new ForbiddenError("ADJUSTMENT_MAKER_CHECKER",
        "The person who proposed this adjustment cannot approve, reject or reverse it; another person must decide");
    }
  }

  private async assertReauthenticated(authCtx: AuthContext, currentPassword?: string) {
    if (!currentPassword) {
      throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Enter your password to confirm this discount");
    }
    const user = await withTenant(authCtx.schoolId, (db) =>
      db.user.findUnique({ where: { id: authCtx.userId }, select: { passwordHash: true } }),
    );
    if (!user?.passwordHash || !(await verifyPassword(user.passwordHash, currentPassword))) {
      throw new ForbiddenError("REAUTHENTICATION_REQUIRED", "Password confirmation failed");
    }
  }

  /**
   * Owner/admin direct discount on an existing invoice. No external
   * (second-person) approval: password re-auth plus explicit confirmation
   * replace the checker step. Recorded as an APPROVED adjustment with
   * maker = checker, original invoice preserved, reversible as usual.
   * Bursar proposals still go through maker-checker propose/approve.
   */
  async discount(authCtx: AuthContext, invoiceId: string, input: DirectDiscountInvoiceInput, ip?: string) {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    await this.assertReauthenticated(authCtx, input.currentPassword);
    const canApprove = await this.canApprove(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await this.lockInvoice(db, authCtx, invoiceId);
      const prior = await db.invoiceAdjustment.findFirst({
        where: { schoolId: authCtx.schoolId, idempotencyKey: input.idempotencyKey } });
      if (prior) {
        if (prior.invoiceId !== invoiceId || prior.deltaKobo !== -input.amountKobo || prior.reason !== input.reason || prior.makerId !== authCtx.userId)
          throw new ConflictError("IDEMPOTENCY_KEY_REUSED", "That discount request key was already used for a different discount");
        return { ...this.toDto(prior, authCtx, canApprove), replayed: true };
      }
      this.assertAdjustable(invoice);
      const pending = await db.invoiceAdjustment.findFirst({
        where: { schoolId: authCtx.schoolId, invoiceId, status: "PENDING_APPROVAL" },
        select: { id: true },
      });
      if (pending) throw new ConflictError("ADJUSTMENT_PENDING_EXISTS", "Decide the pending adjustment before discounting this invoice");
      const resultingTotalDueKobo = invoice.totalDue - input.amountKobo;
      if (resultingTotalDueKobo < 0) throw new ConflictError("ADJUSTMENT_BELOW_ZERO", "Discount cannot exceed the amount due");
      if (resultingTotalDueKobo < invoice.totalPaid) throw new ConflictError("ADJUSTMENT_BELOW_PAID", "Discount cannot reduce the amount due below what has already been paid; use a refund or credit instead");
      const row = await db.invoiceAdjustment.create({
        data: {
          schoolId: authCtx.schoolId, invoiceId, status: "APPROVED",
          deltaKobo: -input.amountKobo, reason: input.reason,
          originalTotalDueKobo: invoice.totalDue, resultingTotalDueKobo,
          makerId: authCtx.userId, checkerId: authCtx.userId,
          decisionNote: "Owner/admin direct discount; password confirmed, no external approval",
          decidedAt: new Date(), idempotencyKey: input.idempotencyKey,
        },
      });
      await db.invoice.update({
        where: { id: invoiceId },
        data: { totalDue: resultingTotalDueKobo, status: recomputeInvoiceStatus({ totalDue: resultingTotalDueKobo, totalPaid: invoice.totalPaid, dueDate: invoice.dueDate }) },
      });
      await this.audit(db, authCtx, ip, "invoice.adjustment.direct_discount", invoiceId, {
        adjustmentId: row.id, deltaKobo: row.deltaKobo, resultingTotalDueKobo,
      });
      return this.toDto(row, authCtx, canApprove);
    });
  }

  async approve(authCtx: AuthContext, invoiceId: string, adjustmentId: string,
    input: { note?: string }, ip?: string) {
    const canApprove = await this.canApprove(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await this.lockInvoice(db, authCtx, invoiceId);
      const row = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      this.assertChecker(authCtx, row);
      if (row.status !== "PENDING_APPROVAL") throw new ConflictError("ADJUSTMENT_ALREADY_DECIDED",
        "This adjustment has already been decided");
      this.assertAdjustable(invoice);
      if (invoice.totalDue !== row.originalTotalDueKobo) throw new ConflictError("ADJUSTMENT_STALE",
        "The invoice amount due changed since this adjustment was proposed; propose a new adjustment");
      const resulting = invoice.totalDue + row.deltaKobo;
      if (resulting < invoice.totalPaid) throw new ConflictError("ADJUSTMENT_BELOW_PAID",
        "Approving would reduce the amount due below what is already paid");
      const claimed = await db.invoiceAdjustment.updateMany({
        where: { id: adjustmentId, schoolId: authCtx.schoolId, invoiceId, status: "PENDING_APPROVAL" },
        data: { status: "APPROVED", checkerId: authCtx.userId,
          decisionNote: input.note ?? null, decidedAt: new Date() },
      });
      if (claimed.count !== 1) throw new ConflictError("ADJUSTMENT_ALREADY_DECIDED",
        "This adjustment has already been decided");
      await db.invoice.update({ where: { id: invoiceId }, data: {
        totalDue: resulting,
        status: recomputeInvoiceStatus({ totalDue: resulting, totalPaid: invoice.totalPaid, dueDate: invoice.dueDate }),
      } });
      await this.audit(db, authCtx, ip, "invoice.adjustment.approved", invoiceId,
        { adjustmentId, deltaKobo: row.deltaKobo, resultingTotalDueKobo: resulting });
      const updated = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      return this.toDto(updated, authCtx, canApprove);
    });
  }

  async reject(authCtx: AuthContext, invoiceId: string, adjustmentId: string,
    input: { note?: string }, ip?: string) {
    const canApprove = await this.canApprove(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.lockInvoice(db, authCtx, invoiceId);
      const row = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      this.assertChecker(authCtx, row);
      const claimed = await db.invoiceAdjustment.updateMany({
        where: { id: adjustmentId, schoolId: authCtx.schoolId, invoiceId, status: "PENDING_APPROVAL" },
        data: { status: "REJECTED", checkerId: authCtx.userId,
          decisionNote: input.note ?? null, decidedAt: new Date() },
      });
      if (claimed.count !== 1) throw new ConflictError("ADJUSTMENT_ALREADY_DECIDED",
        "This adjustment has already been decided");
      await this.audit(db, authCtx, ip, "invoice.adjustment.rejected", invoiceId,
        { adjustmentId, deltaKobo: row.deltaKobo });
      const updated = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      return this.toDto(updated, authCtx, canApprove);
    });
  }

  async reverse(authCtx: AuthContext, invoiceId: string, adjustmentId: string,
    input: { reason: string; currentPassword?: string }, ip?: string) {
    const canApprove = await this.canApprove(authCtx);
    // Maker-checker still applies, except an owner/admin may reverse their
    // own (direct) adjustment with password re-auth instead of a checker.
    const existing = await withTenant(authCtx.schoolId, (db) =>
      this.loadAdjustment(db, authCtx, invoiceId, adjustmentId));
    const isMaker = existing.makerId === authCtx.userId;
    if (isMaker) {
      // Self-reverse is only for a direct owner/admin adjustment
      // (maker = checker). A proposed adjustment that another person
      // approved stays maker-checker on the way back too.
      if (!(existing.checkerId !== null && existing.checkerId === existing.makerId)) {
        throw new ForbiddenError("ADJUSTMENT_MAKER_CHECKER",
          "The person who proposed this adjustment cannot reverse it; another person must decide");
      }
      await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
      await this.assertReauthenticated(authCtx, input.currentPassword);
    }
    return withTenant(authCtx.schoolId, async (db) => {
      const invoice = await this.lockInvoice(db, authCtx, invoiceId);
      const row = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      if (row.makerId === authCtx.userId
        && !(row.checkerId !== null && row.checkerId === row.makerId)) {
        throw new ForbiddenError("ADJUSTMENT_MAKER_CHECKER",
          "The person who proposed this adjustment cannot reverse it; another person must decide");
      }
      if (row.status !== "APPROVED") throw new ConflictError("ADJUSTMENT_NOT_REVERSIBLE",
        "Only an approved adjustment can be reversed");
      this.assertAdjustable(invoice);
      const resulting = invoice.totalDue - row.deltaKobo;
      if (resulting < 0 || resulting < invoice.totalPaid) throw new ConflictError(
        "ADJUSTMENT_REVERSE_BELOW_PAID",
        "Reversing would reduce the amount due below what is already paid");
      const claimed = await db.invoiceAdjustment.updateMany({
        where: { id: adjustmentId, schoolId: authCtx.schoolId, invoiceId, status: "APPROVED" },
        data: { status: "REVERSED", reversedById: authCtx.userId,
          reversalReason: input.reason, reversedAt: new Date() },
      });
      if (claimed.count !== 1) throw new ConflictError("ADJUSTMENT_NOT_REVERSIBLE",
        "Only an approved adjustment can be reversed");
      await db.invoice.update({ where: { id: invoiceId }, data: {
        totalDue: resulting,
        status: recomputeInvoiceStatus({ totalDue: resulting, totalPaid: invoice.totalPaid, dueDate: invoice.dueDate }),
      } });
      await this.audit(db, authCtx, ip, "invoice.adjustment.reversed", invoiceId,
        { adjustmentId, deltaKobo: row.deltaKobo, reason: input.reason, resultingTotalDueKobo: resulting });
      const updated = await this.loadAdjustment(db, authCtx, invoiceId, adjustmentId);
      return this.toDto(updated, authCtx, canApprove);
    });
  }
}
