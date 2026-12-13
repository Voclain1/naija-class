import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module.js";
import { PresenceExtensionsController } from "./presence-extensions.controller.js";
import { PresenceExtensionsService } from "./presence-extensions.service.js";
import { PresenceReportService } from "./presence-report.service.js";
import { PresenceNotificationService } from "./presence-notification.service.js";
import { SmartAttendanceController } from "./smart-attendance.controller.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";

@Module({
  imports: [AuthModule],
  controllers: [SmartAttendanceController, PresenceExtensionsController],
  providers: [SmartAttendanceService, PresenceExtensionsService, PresenceReportService, PresenceNotificationService],
})
export class SmartAttendanceModule {}
