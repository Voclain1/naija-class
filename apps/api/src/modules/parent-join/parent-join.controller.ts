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
  approveParentJoinRequestSchema,
  createParentJoinLinkSchema,
  listParentJoinRequestsQuerySchema,
  type ApproveParentJoinRequestInput,
  type ApproveParentJoinRequestResponse,
  type BulkApproveParentJoinResponse,
  type CreateParentJoinLinkInput,
  type CreateParentJoinLinkResponse,
  type ListParentJoinRequestsQuery,
  type ParentJoinLinkDto,
  type ParentJoinRequestDto,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ParentJoinService } from "./parent-join.service";

// Admin surface for the parent join link (docs/modules/parent-join-link.md).
// `guardian.invite` gate here plus owner/admin in the service: the link
// invites parents into children's records, and approval links a guardian
// to a child, so neither is delegated beyond the school's admins.
@Controller("parent-join")
@UseGuards(AuthGuard, PermissionsGuard)
export class ParentJoinController {
  constructor(private readonly service: ParentJoinService) {}

  @Post("links")
  @HttpCode(201)
  @Permissions("guardian.invite")
  async createLink(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(createParentJoinLinkSchema)) dto: CreateParentJoinLinkInput,
    @Ip() ip: string,
  ): Promise<CreateParentJoinLinkResponse> {
    return this.service.createLink(authCtx, dto, { ipAddress: ip });
  }

  @Get("links")
  @Permissions("guardian.invite")
  async listLinks(
    @CurrentUser() authCtx: AuthContext,
  ): Promise<{ data: ParentJoinLinkDto[] }> {
    return this.service.listLinks(authCtx);
  }

  @Post("links/:id/revoke")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async revokeLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<ParentJoinLinkDto> {
    return this.service.revokeLink(authCtx, id, { ipAddress: ip });
  }

  @Get("requests")
  @Permissions("guardian.invite")
  async listRequests(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listParentJoinRequestsQuerySchema))
    query: ListParentJoinRequestsQuery,
  ): Promise<{ data: ParentJoinRequestDto[] }> {
    return this.service.listRequests(authCtx, query);
  }

  @Post("requests/bulk-approve-strong")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async bulkApproveStrong(
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<BulkApproveParentJoinResponse> {
    return this.service.bulkApproveStrong(authCtx, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  @Post("requests/:id/approve")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async approveRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(approveParentJoinRequestSchema))
    dto: ApproveParentJoinRequestInput,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<ApproveParentJoinRequestResponse> {
    return this.service.approveRequest(authCtx, id, dto, {
      ipAddress: ip,
      userAgent: req.header("user-agent") ?? null,
    });
  }

  @Post("requests/:id/reject")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async rejectRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<ParentJoinRequestDto> {
    return this.service.rejectRequest(authCtx, id, { ipAddress: ip });
  }

  @Post("requests/:id/unlink")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async unlinkRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<ParentJoinRequestDto> {
    return this.service.unlinkRequest(authCtx, id, { ipAddress: ip });
  }
}
