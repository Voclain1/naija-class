import { Body, Controller, Get, HttpCode, Ip, Param, Post, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  submitClaimSchema,
  submitPortalCompletionSchema,
  type ParentCompletionRequestDto,
  type PublicClaimDto,
  type SubmitClaimInput,
  type SubmitPortalCompletionInput,
} from "@school-kit/types";

import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context";
import { CurrentGuardian } from "../../common/auth/current-guardian.decorator";
import { GuardianAuthGuard } from "../../common/auth/guardian-auth.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ParentCompletionService } from "./parent-completion.service";

// Parent-facing surface (docs/modules/parent-completion.md).
//
// Two public claim routes: the token itself is the authorization, exactly
// like the guardian invitation routes, and both are throttled. The claim
// read returns the minimum a parent needs to recognise their child.
//
// Two guarded portal routes: a signed-in guardian proposes changes for a
// child they are linked to (withGuardian composes family isolation on top
// of tenant RLS). Proposals from either surface wait in the admin queue;
// nothing here writes the student/guardian record directly.
@Controller("portal")
export class PortalCompletionController {
  constructor(private readonly service: ParentCompletionService) {}

  @Get("claim/:token")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  async getClaim(@Param("token") token: string): Promise<PublicClaimDto> {
    return this.service.getClaim(token);
  }

  @Post("claim/:token/submit")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async submitClaim(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(submitClaimSchema)) dto: SubmitClaimInput,
    @Ip() ip: string,
  ): Promise<ParentCompletionRequestDto> {
    return this.service.submitClaim(token, dto, { ipAddress: ip });
  }

  @Post("students/:id/completion-requests")
  @HttpCode(201)
  @UseGuards(GuardianAuthGuard)
  async submitPortalRequest(
    @CurrentGuardian() guardianCtx: GuardianAuthContext,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(submitPortalCompletionSchema)) dto: SubmitPortalCompletionInput,
    @Ip() ip: string,
  ): Promise<ParentCompletionRequestDto> {
    return this.service.submitPortalRequest(guardianCtx, id, dto, { ipAddress: ip });
  }

  @Get("students/:id/completion-requests")
  @UseGuards(GuardianAuthGuard)
  async listPortalRequests(
    @CurrentGuardian() guardianCtx: GuardianAuthContext,
    @Param("id") id: string,
  ): Promise<{ data: ParentCompletionRequestDto[] }> {
    return this.service.listPortalRequests(guardianCtx, id);
  }
}
