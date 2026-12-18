import {
  Body,
  Controller,
  Get,
  HttpCode,
  Ip,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";

import {
  correctStaffAttendanceSchema,
  staffAttendanceDayQuerySchema,
  staffAttendanceHistoryQuerySchema,
  staffAttendanceSettingsSchema,
  type CorrectStaffAttendanceInput,
  type MyStaffAttendanceDto,
  type StaffAttendanceDayDto,
  type StaffAttendanceDayQuery,
  type StaffAttendanceHistoryQuery,
  type StaffAttendanceRowDto,
  type StaffAttendanceSettingsDto,
  type StaffAttendanceSettingsInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { StaffAttendanceService } from "./staff-attendance.service.js";

// Staff attendance (2026-12-19): employees clock in/out; owner, admin,
// Principal, Head Teacher and deputies see the whole school; corrections
// are owner/admin/Principal/Head Teacher (deputies read only). The
// service re-checks roles on every route — permission + role, two gates.
@Controller("staff-attendance")
@UseGuards(AuthGuard, PermissionsGuard)
export class StaffAttendanceController {
  constructor(private readonly service: StaffAttendanceService) {}

  @Get("me")
  @Permissions("staff-attendance.clock")
  async mine(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(staffAttendanceHistoryQuerySchema))
    query: StaffAttendanceHistoryQuery,
  ): Promise<MyStaffAttendanceDto> {
    return this.service.mine(authCtx, query);
  }

  @Post("me/clock-in")
  @HttpCode(200)
  @Permissions("staff-attendance.clock")
  async clockIn(
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<StaffAttendanceRowDto> {
    return this.service.clockIn(authCtx, { ipAddress: ip });
  }

  @Post("me/clock-out")
  @HttpCode(200)
  @Permissions("staff-attendance.clock")
  async clockOut(
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
  ): Promise<StaffAttendanceRowDto> {
    return this.service.clockOut(authCtx, { ipAddress: ip });
  }

  @Get("settings")
  @Permissions("staff-attendance.clock")
  async getSettings(
    @CurrentUser() authCtx: AuthContext,
  ): Promise<StaffAttendanceSettingsDto> {
    return this.service.getSettings(authCtx);
  }

  @Put("settings")
  @Permissions("school.update")
  async updateSettings(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(staffAttendanceSettingsSchema))
    dto: StaffAttendanceSettingsInput,
    @Ip() ip: string,
  ): Promise<StaffAttendanceSettingsDto> {
    return this.service.updateSettings(authCtx, dto, { ipAddress: ip });
  }

  @Get()
  @Permissions("staff-attendance.read")
  async day(
    @CurrentUser() authCtx: AuthContext,
    @Query(new ZodValidationPipe(staffAttendanceDayQuerySchema))
    query: StaffAttendanceDayQuery,
  ): Promise<StaffAttendanceDayDto> {
    return this.service.day(authCtx, query);
  }

  @Put(":userId/:date")
  @Permissions("staff-attendance.manage")
  async correct(
    @CurrentUser() authCtx: AuthContext,
    @Param("userId") userId: string,
    @Param("date") date: string,
    @Body(new ZodValidationPipe(correctStaffAttendanceSchema))
    dto: CorrectStaffAttendanceInput,
    @Ip() ip: string,
  ): Promise<StaffAttendanceRowDto> {
    return this.service.correct(authCtx, userId, date, dto, { ipAddress: ip });
  }
}
