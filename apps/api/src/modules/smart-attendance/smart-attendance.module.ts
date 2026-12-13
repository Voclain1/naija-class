import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module.js";
import { SmartAttendanceController } from "./smart-attendance.controller.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";

@Module({
  imports: [AuthModule],
  controllers: [SmartAttendanceController],
  providers: [SmartAttendanceService],
})
export class SmartAttendanceModule {}
