import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  approveStaffJoinRequestSchema,
  createStaffJoinLinkSchema,
  listStaffJoinRequestsQuerySchema,
  type ApproveStaffJoinRequestInput,
  type ApproveStaffJoinRequestResponse,
  type CreateStaffJoinLinkInput,
  type CreateStaffJoinLinkResponse,
  type ListStaffJoinRequestsQuery,
  type StaffJoinLinkDto,
  type StaffJoinRequestDto,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { StaffJoinService } from "./staff-join.service";

// Admin surface for the staff join link (docs/modules/staff-join-link.md).
// `user.invite` gate here plus owner/admin in the service: the link invites
// staff, and approval issues an invitation, so neither is delegated beyond
// the school's admins.
@Controller("staff-join")
@UseGuards(AuthGuard, PermissionsGuard)
export class StaffJoinController {
  constructor(private readonly service: StaffJoinService) {}

  @Post("links")
  @HttpCode(201)
  @Permissions("user.invite")
  async createLink(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(createStaffJoinLinkSchema)) dto: CreateStaffJoinLinkInput,
    @Ip() ip: string,
  ): Promise<CreateStaffJoinLinkResponse> {
    return this.service.createLink(authCtx, dto, { ipAddress: ip });
  }

  @Get("links")
  @Permissions("user.invite")
  async listLinks(
    @CurrentUser() authCtx: AuthContext,
  ): Promise<{ data: StaffJoinLinkDto[] }> {
    return this.service.listLinks(authCtx);
  }

  @Post("links/:id/revoke")
  @HttpCode(200)
  @Permissions("user.invite")
  async revokeLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<StaffJoinLinkDto> {
    return this.service.revokeLink(authCtx, id, { ipAddress: ip });
  }

  @Get("requests")
  @Permissions("user.invite")
  async listRequests(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listStaffJoinRequestsQuerySchema))
    query: ListStaffJoinRequestsQuery,
  ): Promise<{ data: StaffJoinRequestDto[] }> {
    return this.service.listRequests(authCtx, query);
  }

  @Post("requests/:id/approve")
  @HttpCode(200)
  @Permissions("user.invite")
  async approveRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(approveStaffJoinRequestSchema))
    dto: ApproveStaffJoinRequestInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<ApproveStaffJoinRequestResponse> {
    return this.service.approveRequest(authCtx, id, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  @Post("requests/:id/reject")
  @HttpCode(200)
  @Permissions("user.invite")
  async rejectRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<StaffJoinRequestDto> {
    return this.service.rejectRequest(authCtx, id, { ipAddress: ip });
  }
}
