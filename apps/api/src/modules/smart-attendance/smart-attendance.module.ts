import { Module } from "@nestjs/common";

import { AuthModule } from "../auth/auth.module.js";
import { PresenceExtensionsController } from "./presence-extensions.controller.js";
import { PresenceExtensionsService } from "./presence-extensions.service.js";
import { PresenceReportService } from "./presence-report.service.js";
import { PresenceReadController } from "./presence-read.controller.js";
import { PresenceReadService } from "./presence-read.service.js";
import { PresenceNotificationService } from "./presence-notification.service.js";
import { SmartAttendanceController } from "./smart-attendance.controller.js";
import { SmartAttendanceService } from "./smart-attendance.service.js";
import { ClassroomConfirmationService } from "./classroom-confirmation.service.js";

@Module({
  imports: [AuthModule],
  controllers: [SmartAttendanceController, PresenceExtensionsController, PresenceReadController],
  providers: [SmartAttendanceService, ClassroomConfirmationService, PresenceExtensionsService, PresenceReportService, PresenceNotificationService, PresenceReadService],
})
export class SmartAttendanceModule {}
