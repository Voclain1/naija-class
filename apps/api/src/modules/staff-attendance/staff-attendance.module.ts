import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module.js";
import { StaffAttendanceController } from "./staff-attendance.controller.js";
import { StaffAttendanceService } from "./staff-attendance.service.js";

// Staff attendance (2026-12-19): employee clock-in/out with leadership
// visibility. See docs/modules/staff-attendance.md.
@Module({
  imports: [AuthModule],
  controllers: [StaffAttendanceController],
  providers: [StaffAttendanceService],
  exports: [StaffAttendanceService],
})
export class StaffAttendanceModule {}
