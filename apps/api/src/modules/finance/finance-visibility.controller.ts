import { Body, Controller, Delete, Get, HttpCode, Ip, Put, Query, UseGuards } from "@nestjs/common";
import {
  setFinanceVisibilitySchema,
  type FinanceVisibilitySettingsDto,
  type SetFinanceVisibilityInput,
} from "@school-kit/types";
import { z } from "zod";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { FinanceVisibilityService } from "./finance-visibility.service.js";

const clearFinanceVisibilitySchema = z.object({
  subjectType: z.enum(["ROLE", "USER"]),
  roleKey: z
    .enum(["principal", "head_teacher", "vice_principal", "assistant_head_teacher"])
    .optional(),
  userId: z.string().uuid().optional(),
});

// Settings → Finance visibility. finance-visibility.manage is owner/admin
// only; the service re-asserts the role (two gates, house discipline).
@Controller("finance-visibility")
@UseGuards(AuthGuard, PermissionsGuard)
export class FinanceVisibilityController {
  constructor(private readonly service: FinanceVisibilityService) {}

  @Get()
  @Permissions("finance-visibility.manage")
  settings(@CurrentUser() authCtx: AuthContext): Promise<FinanceVisibilitySettingsDto> {
    return this.service.settings(authCtx);
  }

  @Put()
  @HttpCode(200)
  @Permissions("finance-visibility.manage")
  set(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(setFinanceVisibilitySchema)) dto: SetFinanceVisibilityInput,
    @Ip() ip: string,
  ): Promise<FinanceVisibilitySettingsDto> {
    return this.service.set(authCtx, dto, { ipAddress: ip });
  }

  @Delete()
  @HttpCode(200)
  @Permissions("finance-visibility.manage")
  clear(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(clearFinanceVisibilitySchema))
    query: z.infer<typeof clearFinanceVisibilitySchema>,
    @Ip() ip: string,
  ): Promise<FinanceVisibilitySettingsDto> {
    return this.service.clear(authCtx, query, { ipAddress: ip });
  }
}
