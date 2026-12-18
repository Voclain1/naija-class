import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  studentFinanceSearchSchema,
  type StudentFinanceSearchInput,
  type StudentFinanceSearchResultDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { FinanceOption } from "../../common/auth/finance-visibility.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { StudentFinanceSearchService } from "./student-finance-search.service.js";

@Controller("finance/student-balances")
@UseGuards(AuthGuard, PermissionsGuard)
export class StudentFinanceSearchController {
  constructor(private readonly search: StudentFinanceSearchService) {}

  // invoice.read is held by owner/admin/bursar; a finance-visibility grant
  // with the invoices option also opens it. The service re-checks both.
  @Get()
  @Permissions("invoice.read")
  @FinanceOption("invoices")
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  find(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(studentFinanceSearchSchema)) query: StudentFinanceSearchInput,
  ): Promise<StudentFinanceSearchResultDto> {
    return this.search.search(authCtx, query);
  }
}
