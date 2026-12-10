import { Module } from "@nestjs/common";

import { EmailModule } from "../../common/email/email.module.js";
import { AuthModule } from "../auth/auth.module";
import { StaffAccessService } from "./staff-access.service";
import { StaffController } from "./staff.controller";
import { StaffService } from "./staff.service";

@Module({
  imports: [AuthModule, EmailModule],
  controllers: [StaffController],
  providers: [StaffService, StaffAccessService],
  exports: [StaffService, StaffAccessService],
})
export class StaffModule {}
