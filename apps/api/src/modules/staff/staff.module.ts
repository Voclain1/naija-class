import { Module } from "@nestjs/common";

import { EmailModule } from "../../common/email/email.module.js";
import { AuthModule } from "../auth/auth.module";
import { LoginLockoutService } from "../../common/auth/login-lockout.js";
import { StaffAccessService } from "./staff-access.service";
import { StaffReauthLimiter } from "./staff-reauth-limiter";
import { StaffController } from "./staff.controller";
import { StaffService } from "./staff.service";

@Module({
  imports: [AuthModule, EmailModule],
  controllers: [StaffController],
  providers: [StaffService, StaffAccessService, StaffReauthLimiter, LoginLockoutService],
  exports: [StaffService, StaffAccessService],
})
export class StaffModule {}
