import { Body, Controller, Get, Header, HttpCode, Post, Query, StreamableFile, UseGuards } from "@nestjs/common";
import {
  presenceDashboardQuery, presenceDayCsvQuery, presenceDaysQuery, presenceEventCsvQuery, presenceEventsQuery,
  presenceOperatorQuery, presenceReportInput, presenceReviewQuery,
  type PresenceDayCsvQuery, type PresenceDayQuery, type PresenceEventCsvQuery, type PresenceEventQuery,
  type PresenceOperatorQuery, type PresenceReportInput, type PresenceReviewQuery,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { PresenceExtensionsService } from "./presence-extensions.service.js";
import { PresenceReadService } from "./presence-read.service.js";
import { PresenceReportService } from "./presence-report.service.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";

function csv(buffer: Buffer, label: "days" | "events", dates: { from: string; to: string }) {
  return new StreamableFile(buffer, {
    type: "text/csv; charset=utf-8", disposition: `attachment; filename="attendance-${label}-${dates.from}-${dates.to}.csv"`,
  });
}

@Controller("smart-attendance/read")
@UseGuards(AuthGuard)
export class PresenceReadController {
  constructor(private readonly reads: PresenceReadService, private readonly presence: SmartAttendanceService,
    private readonly extensions: PresenceExtensionsService, private readonly reports: PresenceReportService) {}

  @Get("dashboard")
  @Header("Cache-Control", "no-store")
  dashboard(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceDashboardQuery)) query: { day: string }) {
    return this.reads.dashboard(ctx, query.day);
  }

  @Get("operators")
  @Header("Cache-Control", "no-store")
  operators(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceOperatorQuery)) query: PresenceOperatorQuery) {
    return this.reads.operators(ctx, query);
  }

  @Get("days")
  @Header("Cache-Control", "no-store")
  days(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceDaysQuery)) query: PresenceDayQuery) {
    return this.presence.days(ctx, query, true);
  }

  @Get("events")
  @Header("Cache-Control", "no-store")
  events(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceEventsQuery)) query: PresenceEventQuery) {
    return this.presence.events(ctx, query, false, true);
  }

  @Get("offline-reviews")
  @Header("Cache-Control", "no-store")
  reviews(@CurrentUser() ctx: AuthContext, @Query(new ZodValidationPipe(presenceReviewQuery)) query: PresenceReviewQuery) {
    return this.extensions.reviews(ctx, query.offset, true, query.id);
  }

  @Post("reports")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  report(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceReportInput)) input: PresenceReportInput) {
    return this.reports.report(ctx, input, false, true);
  }

  @Post("exports/days.csv")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async exportDays(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceDayCsvQuery)) query: PresenceDayCsvQuery) {
    return csv(await this.reads.daysCsv(ctx, query), "days", query);
  }

  @Post("exports/events.csv")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", "nosniff")
  async exportEvents(@CurrentUser() ctx: AuthContext, @Body(new ZodValidationPipe(presenceEventCsvQuery)) query: PresenceEventCsvQuery) {
    return csv(await this.reads.eventsCsv(ctx, query), "events", query);
  }
}
