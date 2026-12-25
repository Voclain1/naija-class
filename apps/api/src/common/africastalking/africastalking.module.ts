import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";

import { AfricaTalkingService } from "./africastalking.service.js";

@Module({
  imports: [ConfigModule],
  providers: [AfricaTalkingService],
  exports: [AfricaTalkingService],
})
export class AfricaTalkingModule {}
