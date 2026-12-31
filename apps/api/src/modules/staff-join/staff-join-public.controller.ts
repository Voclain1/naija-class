import { Body, Controller, Get, HttpCode, Ip, Param, Post } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  submitStaffJoinSchema,
  type PublicStaffJoinDto,
  type StaffJoinRequestDto,
  type SubmitStaffJoinInput,
} from "@school-kit/types";

import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { StaffJoinService } from "./staff-join.service";

// Public staff-join surface (docs/modules/staff-join-link.md). The link
// token itself is the authorization, exactly like the parent claim routes,
// and both routes are throttled. A submission creates only a PENDING
// request in the admin queue — no account, role or invitation.
@Controller("staff-join")
export class StaffJoinPublicController {
  constructor(private readonly service: StaffJoinService) {}

  @Get(":token")
  @Throttle({ default: { ttl: 60000, limit: 30 } })
  async getJoin(@Param("token") token: string): Promise<PublicStaffJoinDto> {
    return this.service.getPublicJoin(token);
  }

  @Post(":token/submit")
  @HttpCode(201)
  @Throttle({ default: { ttl: 60000, limit: 10 } })
  async submit(
    @Param("token") token: string,
    @Body(new ZodValidationPipe(submitStaffJoinSchema)) dto: SubmitStaffJoinInput,
    @Ip() ip: string,
  ): Promise<StaffJoinRequestDto> {
    return this.service.submitRequest(token, dto, { ipAddress: ip });
  }
}
