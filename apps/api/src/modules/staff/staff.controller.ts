import { Body, Controller, Get, Headers, HttpCode, Ip, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import {
  confirmReactivateSchema,
  confirmRoleChangeSchema,
  confirmSuspendSchema,
  listStaffQuerySchema,
  reactivateBodySchema,
  revokeSessionsSchema,
  roleChangeBodySchema,
  staffActivityQuerySchema,
  suspendBodySchema,
  updateStaffSchema,
  type ConfirmReactivateInput,
  type ConfirmRoleChangeInput,
  type ConfirmSuspendInput,
  type ListStaffQueryParsed,
  type RevokeSessionsInput,
  type RoleChangeBody,
  type StaffActivityQuery,
  type StaffActivityResponse,
  type StaffDetailDto,
  type StaffListResponse,
  type StaffOperationOutcomeDto,
  type StaffOperationPreviewDto,
  type StaffRoleCatalogueResponse,
  type UpdateStaffInput,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { StaffAccessService } from "./staff-access.service";
import { StaffService } from "./staff.service";

// Staff Management 2.0 (docs/modules/staff-management-v2-api-contract.md).
//
// Two gates, as everywhere: this controller's @Permissions (PermissionsGuard
// re-reads the caller's roles on every request) and, inside the services, the
// owner|admin assertion plus the authority matrix (staff-authority.ts), which
// decides who may do THIS to THAT person. Static routes are declared before
// ":id" so "roles" is never read as an id.
@Controller("staff")
@UseGuards(AuthGuard, PermissionsGuard)
export class StaffController {
  constructor(
    private readonly staff: StaffService,
    private readonly access: StaffAccessService,
  ) {}

  @Get()
  @Permissions("user.read")
  list(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listStaffQuerySchema)) query: ListStaffQueryParsed,
  ): Promise<StaffListResponse> {
    return this.staff.list(authCtx, query);
  }

  @Get("roles")
  @Permissions("role.read")
  roles(@CurrentUser() authCtx: AuthContext): Promise<StaffRoleCatalogueResponse> {
    return this.staff.roleCatalogue(authCtx);
  }

  @Get(":id")
  @Permissions("user.read")
  detail(@CurrentUser() authCtx: AuthContext, @Param("id") id: string): Promise<StaffDetailDto> {
    return this.staff.detail(authCtx, id);
  }

  @Get(":id/activity")
  @Permissions("user.read")
  activity(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Query(new ZodValidationPipe(staffActivityQuerySchema)) query: StaffActivityQuery,
  ): Promise<StaffActivityResponse> {
    return this.staff.activity(authCtx, id, query);
  }

  @Patch(":id")
  @Permissions("user.update")
  update(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(updateStaffSchema)) body: UpdateStaffInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StaffOperationOutcomeDto> {
    return this.staff.update(authCtx, id, body, ctxOf(ip, req));
  }

  // ---- roles ---------------------------------------------------------------

  @Post(":id/roles/preview")
  @HttpCode(200)
  @Permissions("role.update")
  previewRoles(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(roleChangeBodySchema)) body: RoleChangeBody,
  ): Promise<StaffOperationPreviewDto> {
    return this.access.previewRoleChange(authCtx, id, body);
  }

  @Post(":id/roles")
  @HttpCode(200)
  @Permissions("role.update")
  changeRoles(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(confirmRoleChangeSchema)) body: ConfirmRoleChangeInput,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StaffOperationOutcomeDto> {
    return this.access.confirmRoleChange(authCtx, id, body, ctxOf(ip, req), key ?? null);
  }

  // ---- suspend / reactivate ------------------------------------------------

  @Post(":id/suspend/preview")
  @HttpCode(200)
  @Permissions("user.deactivate")
  previewSuspend(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(suspendBodySchema)) _body: Record<string, never>,
  ): Promise<StaffOperationPreviewDto> {
    return this.access.previewSuspend(authCtx, id);
  }

  @Post(":id/suspend")
  @HttpCode(200)
  @Permissions("user.deactivate")
  suspend(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(confirmSuspendSchema)) body: ConfirmSuspendInput,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StaffOperationOutcomeDto> {
    return this.access.confirmSuspend(authCtx, id, body, ctxOf(ip, req), key ?? null);
  }

  @Post(":id/reactivate/preview")
  @HttpCode(200)
  @Permissions("user.deactivate")
  previewReactivate(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reactivateBodySchema)) _body: Record<string, never>,
  ): Promise<StaffOperationPreviewDto> {
    return this.access.previewReactivate(authCtx, id);
  }

  @Post(":id/reactivate")
  @HttpCode(200)
  @Permissions("user.deactivate")
  reactivate(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(confirmReactivateSchema)) body: ConfirmReactivateInput,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StaffOperationOutcomeDto> {
    return this.access.confirmReactivate(authCtx, id, body, ctxOf(ip, req), key ?? null);
  }

  // ---- sessions ------------------------------------------------------------

  @Post(":id/sessions/revoke")
  @HttpCode(200)
  @Permissions("user.update")
  revokeSessions(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(revokeSessionsSchema)) body: RevokeSessionsInput,
    @Headers("idempotency-key") key: string | undefined,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<StaffOperationOutcomeDto> {
    return this.access.revokeSessions(authCtx, id, body, ctxOf(ip, req), key ?? null);
  }
}

function ctxOf(ip: string, req: Request) {
  return { ipAddress: ip, userAgent: req.header("user-agent") ?? null };
}
