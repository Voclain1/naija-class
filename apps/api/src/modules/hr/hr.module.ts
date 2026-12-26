import { Module } from "@nestjs/common";
import { FeatureSwitchesModule } from "../../common/features/feature-switches.module";
import { HrController } from "./hr.controller.js";
import { HrPayrollController } from "./hr-payroll.controller.js";
import { HrPayrollService } from "./hr-payroll.service.js";
import { HrService } from "./hr.service.js";

@Module({
  imports: [FeatureSwitchesModule],
  controllers: [HrController, HrPayrollController],
  providers: [HrService, HrPayrollService],
})
export class HrModule {}
