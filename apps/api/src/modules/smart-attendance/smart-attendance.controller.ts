import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import {
  presenceClassroomConfirmQrSchema, presenceClassroomQuery, presenceClassroomQuickRosterSchema,
  presenceCorrectionSchema, presenceDaysQuery, presenceEventsQuery,
  presenceLookupSchema, presencePolicySchema, presenceScanSchema, presenceStationSchema,
  type PresenceClassroomConfirmQrInput, type PresenceClassroomQuery,
  type PresenceClassroomQuickRosterInput, type PresenceCorrectionInput, type PresenceDayQuery,
  type PresenceEventQuery, type PresenceLookupInput, type PresencePolicyInput,
  type PresenceScanInput, type PresenceStationDto,
} from "@school-kit/types";
import { z } from "zod";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";
import { ClassroomConfirmationService } from "./classroom-confirmation.service.js";
import { PresenceNotificationService } from "./presence-notification.service.js";

const stationQuery = z.object({
  mine: z.enum(["true", "false"]).default("true"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10000).default(0),
}).strict();

@Controller("smart-attendance")
@UseGuards(AuthGuard)
export class SmartAttendanceController {
  constructor(
    private readonly service: SmartAttendanceService,
    private readonly notifications: PresenceNotificationService,
    private readonly classroomConfirmation: ClassroomConfirmationService,
  ) {}

  /** What the caller may open in Smart Attendance (Phase 1 discovery). */
  @Get("access")
  @Header("Cache-Control", "no-store")
  access(@CurrentUser() ctx: AuthContext) {
    return this.service.access(ctx);
  }

  /** One arm's classroom confirmation view; form teacher or owner/admin. */
  @Get("classroom/:classArmId")
  @Header("Cache-Control", "no-store")
  classroom(
    @CurrentUser() ctx: AuthContext,
    @Param("classArmId", ParseUUIDPipe) classArmId: string,
    @Query(new ZodValidationPipe(presenceClassroomQuery)) query: PresenceClassroomQuery,
  ) {
    return this.service.classroom(ctx, classArmId.toLowerCase(), query.day);
  }

  /** Confirm one student by scanning their existing ID card (Phase 2). */
  @Post("classroom/:classArmId/confirm-qr")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { limit: 900, ttl: 60_000 } })
  confirmQr(
    @CurrentUser() ctx: AuthContext,
    @Param("classArmId", ParseUUIDPipe) classArmId: string,
    @Body(new ZodValidationPipe(presenceClassroomConfirmQrSchema)) body: PresenceClassroomConfirmQrInput,
  ) {
    return this.classroomConfirmation.confirmQr(ctx, classArmId.toLowerCase(), body);
  }

  /** Confirm a reviewed roster selection in one batch (Phase 2). */
  @Post("classroom/:classArmId/confirm-roster")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  confirmRoster(
    @CurrentUser() ctx: AuthContext,
    @Param("classArmId", ParseUUIDPipe) classArmId: string,
    @Body(new ZodValidationPipe(presenceClassroomQuickRosterSchema)) body: PresenceClassroomQuickRosterInput,
  ) {
    return this.classroomConfirmation.confirmQuickRoster(ctx, classArmId.toLowerCase(), body);
  }

  @Get("policy")
  @Header("Cache-Control", "no-store")
  policy(@CurrentUser() ctx: AuthContext) {
    return this.service.policy(ctx);
  }

  @Put("policy")
  configure(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presencePolicySchema)) body: PresencePolicyInput) {
    return this.service.configure(ctx, body);
  }

  @Get("stations")
  @Header("Cache-Control", "no-store")
  stations(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(stationQuery)) query: z.infer<typeof stationQuery>) {
    return this.service.stations(ctx, query.mine === "true", query.limit, query.offset);
  }

  @Put("stations")
  saveStation(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceStationSchema)) body: PresenceStationDto) {
    return this.service.saveStation(ctx, body);
  }

  @Post("lookup")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { limit: 900, ttl: 60_000 } })
  lookup(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceLookupSchema)) body: PresenceLookupInput) {
    return this.service.lookup(ctx, body);
  }

  @Post("scans")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Throttle({ default: { limit: 900, ttl: 60_000 } })
  async scan(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceScanSchema)) body: PresenceScanInput) {
    const result = await this.service.scan(ctx, body);
    await this.notifications.notify(ctx.schoolId, result);
    return result;
  }

  @Post("events/:id/corrections")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  correct(@CurrentUser() ctx: AuthContext, @Param("id", ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(presenceCorrectionSchema)) body: PresenceCorrectionInput) {
    return this.service.correct(ctx, id.toLowerCase(), body);
  }

  @Get("days")
  @Header("Cache-Control", "no-store")
  days(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceDaysQuery)) query: PresenceDayQuery) {
    return this.service.days(ctx, query);
  }

  @Get("events")
  @Header("Cache-Control", "no-store")
  events(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceEventsQuery)) query: PresenceEventQuery) {
    return this.service.events(ctx, query);
  }

  @Post("exports/events")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  exportEvents(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceEventsQuery)) body: PresenceEventQuery) {
    return this.service.events(ctx, body, true);
  }
}
