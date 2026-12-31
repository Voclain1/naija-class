import { Body, Controller, Get, HttpCode, Ip, Param, Post } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  submitParentJoinSchema,
  type PublicParentJoinDto,
  type SubmitParentJoinInput,
  type SubmitParentJoinResponse,
} from "@school-kit/types";

import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { ParentJoinService } from "./parent-join.service";

// Public parent-join surface (docs/modules/parent-join-link.md). The
// link token itself is the authorization, exactly like the staff join
// and parent claim routes, and both routes are throttled. The public
// read exposes school + class names only; a submission creates only
// PENDING requests and answers generically, so the link cannot probe
// the roster.
@Controller("parent-join")
export class ParentJoinPublicController {
  constructor(private readonly service: ParentJoinService) {}

  @Get(":token")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  async getJoin(@Param("token") token: string): Promise<PublicParentJoinDto> {
    return this.service.getPublicJoin(token);
  }

  @Post(":token/submit")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async submit(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(submitParentJoinSchema)) dto: SubmitParentJoinInput,
    @Ip() ip: string,
  ): Promise<SubmitParentJoinResponse> {
    return this.service.submitRequest(token, dto, { ipAddress: ip });
  }
}
