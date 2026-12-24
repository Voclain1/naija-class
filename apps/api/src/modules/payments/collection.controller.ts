import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, UseGuards } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  recordInboundCreditSchema, resolveInboundCreditSchema,
  type RecordInboundCreditInput, type ResolveInboundCreditInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { FinanceOption } from "../../common/auth/finance-visibility.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { CollectionService } from "./collection.service.js";

// Owner/admin/bursar finance surface (payment.read/record + finance
// visibility, same gate as student wallet). Parents never call this.
@Controller("collection")
@UseGuards(AuthGuard, PermissionsGuard)
export class CollectionController {
  constructor(private readonly collection: CollectionService) {}

  @Get("students/:studentId/identity")
  @Permissions("payment.read")
  @FinanceOption("payments")
  identity(@CurrentUser() auth: AuthContext, @Param("studentId") studentId: string) {
    return withTenant(auth.schoolId, (db) => this.collection.identity(db, auth.schoolId, studentId));
  }

  @Get("transactions")
  @Permissions("payment.read")
  @FinanceOption("payments")
  transactions(@CurrentUser() auth: AuthContext) {
    return withTenant(auth.schoolId, (db) => this.collection.transactions(db, auth.schoolId));
  }

  @Get("transactions/:type/:id")
  @Permissions("payment.read")
  @FinanceOption("payments")
  transactionDetail(@CurrentUser() auth: AuthContext, @Param("type") type: string, @Param("id") id: string) {
    const types = ["WALLET_TOPUP", "PAYMENT", "BANK_CLAIM", "REFUND", "INBOUND_CREDIT"] as const;
    if (!(types as readonly string[]).includes(type)) throw new BadRequestException("Unknown transaction type.");
    return withTenant(auth.schoolId, (db) => this.collection.transactionDetail(db, { schoolId: auth.schoolId, type: type as typeof types[number], id }));
  }

  @Get("transactions/export.csv")
  @Permissions("payment.read")
  @FinanceOption("payments")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Content-Disposition", 'attachment; filename="collection-transactions.csv"')
  async exportCsv(@CurrentUser() auth: AuthContext) {
    return withTenant(auth.schoolId, async (db) =>
      this.collection.toCsv(await this.collection.transactions(db, auth.schoolId, 1000)));
  }

  @Post("inbound-credits")
  @HttpCode(201)
  @Permissions("payment.record")
  @FinanceOption("payments")
  record(@CurrentUser() auth: AuthContext,
    @Body(new ZodValidationPipe(recordInboundCreditSchema)) input: RecordInboundCreditInput) {
    return withTenant(auth.schoolId, (db) =>
      this.collection.recordInbound(db, { schoolId: auth.schoolId, actorUserId: auth.userId, input }));
  }

  @Post("inbound-credits/:id/resolve")
  @Permissions("payment.record")
  @FinanceOption("payments")
  resolve(@CurrentUser() auth: AuthContext, @Param("id") id: string,
    @Body(new ZodValidationPipe(resolveInboundCreditSchema)) input: ResolveInboundCreditInput) {
    return withTenant(auth.schoolId, (db) => this.collection.resolveInbound(db, {
      schoolId: auth.schoolId, actorUserId: auth.userId, creditId: id,
      studentId: input.studentId, reason: input.reason }));
  }
}
