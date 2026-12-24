import { Module } from "@nestjs/common";
import { FeatureSwitchesModule } from "../../common/features/feature-switches.module";
import { HrController } from "./hr.controller.js";
import { HrService } from "./hr.service.js";

@Module({
  imports: [FeatureSwitchesModule],
  controllers: [HrController],
  providers: [HrService],
})
export class HrModule {}
