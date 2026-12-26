import { Module } from "@nestjs/common";

import { ParentCompletionController } from "./parent-completion.controller";
import { ParentCompletionService } from "./parent-completion.service";
import { PortalCompletionController } from "./portal-completion.controller";

@Module({
  controllers: [ParentCompletionController, PortalCompletionController],
  providers: [ParentCompletionService],
})
export class ParentCompletionModule {}
