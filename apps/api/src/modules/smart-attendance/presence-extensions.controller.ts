import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from "@nestjs/common";
import {
  presenceCalendarInput, presenceDeviceProof, presenceEnrollDevice, presenceFeaturesInput, presenceMobileLookup,
  presenceMobileScan, presenceOfflineDecision, presenceReportInput, presenceScheduleInput, presenceSyncInput,
  type PresenceCalendarInput, type PresenceDeviceProof, type PresenceEnrollDevice, type PresenceFeaturesInput,
  type PresenceLookupInput, type PresenceOfflineDecision, type PresenceReportInput, type PresenceScanInput,
  type PresenceScheduleInput, type PresenceSyncInput,
} from "@school-kit/types";
import { z } from "zod";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { PresenceExtensionsService } from "./presence-extensions.service.js";
import { PresenceReportService } from "./presence-report.service.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";

const offsetSchema = new ZodValidationPipe(z.coerce.number().int().min(0).max(10_000).default(0));

@Controller("smart-attendance/extensions")
@UseGuards(AuthGuard)
export class PresenceExtensionsController {
  constructor(private readonly extensions: PresenceExtensionsService, private readonly presence: SmartAttendanceService,
    private readonly reports: PresenceReportService) {}

  @Get("features")
  @Header("Cache-Control", "no-store")
  features(@CurrentUser() ctx: AuthContext) { return this.extensions.features(ctx); }

  @Put("features")
  updateFeatures(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceFeaturesInput)) input: PresenceFeaturesInput) {
    return this.extensions.features(ctx, input);
  }

  @Get("devices")
  @Header("Cache-Control", "no-store")
  devices(@CurrentUser() ctx: AuthContext, @Query("offset", offsetSchema) offset: number) {
    return this.extensions.devices(ctx, offset);
  }

  @Post("devices")
  @Header("Cache-Control", "no-store")
  enroll(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceEnrollDevice)) input: PresenceEnrollDevice) {
    return this.extensions.enroll(ctx, input);
  }

  @Post("devices/:id/revoke")
  @HttpCode(200)
  revoke(@CurrentUser() ctx: AuthContext, @Param("id", ParseUUIDPipe) id: string) {
    return this.extensions.revoke(ctx, id.toLowerCase());
  }

  @Post("offline/grants")
  @Header("Cache-Control", "no-store")
  grant(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceDeviceProof)) input: PresenceDeviceProof) {
    return this.extensions.grant(ctx, input);
  }

  @Post("offline/sync")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  sync(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceSyncInput)) input: PresenceSyncInput) {
    return this.extensions.sync(ctx, input);
  }

  @Get("offline/reviews")
  @Header("Cache-Control", "no-store")
  reviews(@CurrentUser() ctx: AuthContext, @Query("offset", offsetSchema) offset: number) {
    return this.extensions.reviews(ctx, offset);
  }

  @Post("offline/reviews/:id")
  @HttpCode(200)
  review(@CurrentUser() ctx: AuthContext, @Param("id", ParseUUIDPipe) id: string,
    @Body(new ZodValidationPipe(presenceOfflineDecision)) input: PresenceOfflineDecision) {
    return this.extensions.review(ctx, id.toLowerCase(), input);
  }

  @Post("mobile/credential")
  @Header("Cache-Control", "no-store")
  credential(@CurrentUser() ctx: AuthContext) { return this.extensions.mobileCredential(ctx); }

  @Post("mobile/lookup")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  lookup(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceMobileLookup)) input: PresenceLookupInput) {
    return this.extensions.mobileLookup(ctx, input);
  }

  @Post("mobile/scans")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  scan(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceMobileScan)) input: PresenceScanInput) {
    return this.presence.scan(ctx, input, true);
  }

  @Get("schedules")
  @Header("Cache-Control", "no-store")
  schedules(@CurrentUser() ctx: AuthContext, @Query("offset", offsetSchema) offset: number) {
    return this.reports.schedules(ctx, offset);
  }

  @Put("schedules")
  schedule(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceScheduleInput)) input: PresenceScheduleInput) {
    return this.reports.schedule(ctx, input);
  }

  @Put("calendar")
  calendar(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceCalendarInput)) input: PresenceCalendarInput) {
    return this.reports.calendar(ctx, input);
  }

  @Post("reports/query")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  report(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceReportInput)) input: PresenceReportInput) {
    return this.reports.report(ctx, input);
  }

  @Post("reports/export")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  exportReport(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceReportInput)) input: PresenceReportInput) {
    return this.reports.report(ctx, input, true);
  }
}
