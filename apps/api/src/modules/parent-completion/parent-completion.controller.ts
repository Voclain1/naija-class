import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  parentCompletenessQuerySchema,
  createClaimLinkSchema,
  listCompletionRequestsQuerySchema,
  reviewCompletionRequestSchema,
  type ParentCompletenessQuery,
  type CreateClaimLinkInput,
  type ListCompletionRequestsQuery,
  type ParentCompletionCompletenessResponse,
  type ParentCompletionRequestDto,
  type ParentCompletionRequestListResponse,
  type ReviewCompletionRequestInput,
  type StudentClaimLinkDto,
  type StudentClaimLinkStatusDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ParentCompletionService } from "./parent-completion.service";

// Admin surface for parent completion (docs/modules/parent-completion.md).
// Every route is owner/admin in the service as defense-in-depth, on top of
// the permission gate here: claim links hand a parent a way into a child's
// record, and approvals write guardian/DOB data, so neither is delegated
// beyond the school's admins. Class placement stays admin-only and is not
// reachable from any parent payload.
@Controller("parent-completion")
@UseGuards(AuthGuard, PermissionsGuard)
export class ParentCompletionController {
  constructor(private readonly service: ParentCompletionService) {}

  @Post("students/:studentId/claim-links")
  @HttpCode(201)
  @Permissions("guardian.invite")
  async createClaimLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
    @Body(new ZodValidationPipe(createClaimLinkSchema)) dto: CreateClaimLinkInput,
    @Ip() ip: string,
  ): Promise<StudentClaimLinkDto> {
    return this.service.createClaimLink(authCtx, studentId, dto, { ipAddress: ip });
  }

  @Get("students/:studentId/claim-links")
  @Permissions("guardian.invite")
  async listClaimLinks(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId") studentId: string,
  ): Promise<{ data: StudentClaimLinkStatusDto[] }> {
    return this.service.listClaimLinks(authCtx, studentId);
  }

  @Post("claim-links/:id/revoke")
  @HttpCode(200)
  @Permissions("guardian.invite")
  async revokeClaimLink(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Ip() ip: string,
  ): Promise<StudentClaimLinkStatusDto> {
    return this.service.revokeClaimLink(authCtx, id, { ipAddress: ip });
  }

  @Get("requests")
  @Permissions("guardian.update")
  async listRequests(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(listCompletionRequestsQuerySchema))
    query: ListCompletionRequestsQuery,
  ): Promise<ParentCompletionRequestListResponse> {
    return this.service.listRequests(authCtx, query);
  }

  @Post("requests/:id/approve")
  @HttpCode(200)
  @Permissions("guardian.update")
  async approveRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reviewCompletionRequestSchema)) dto: ReviewCompletionRequestInput,
    @Ip() ip: string,
  ): Promise<ParentCompletionRequestDto> {
    return this.service.approveRequest(authCtx, id, dto, { ipAddress: ip });
  }

  @Post("requests/:id/reject")
  @HttpCode(200)
  @Permissions("guardian.update")
  async rejectRequest(
    @CurrentUser() authCtx: AuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reviewCompletionRequestSchema)) dto: ReviewCompletionRequestInput,
    @Ip() ip: string,
  ): Promise<ParentCompletionRequestDto> {
    return this.service.rejectRequest(authCtx, id, dto, { ipAddress: ip });
  }

  @Get("completeness")
  @Permissions("guardian.update")
  async completeness(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(parentCompletenessQuerySchema)) query: ParentCompletenessQuery,
  ): Promise<ParentCompletionCompletenessResponse> {
    return this.service.completeness(authCtx, query);
  }
}
