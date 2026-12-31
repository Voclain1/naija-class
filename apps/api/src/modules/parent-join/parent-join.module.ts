import { Module } from "@nestjs/common";

import { GuardiansModule } from "../guardians/guardians.module";
import { ParentJoinPublicController } from "./parent-join-public.controller";
import { ParentJoinController } from "./parent-join.controller";
import { ParentJoinService } from "./parent-join.service";

@Module({
  // GuardiansModule exports GuardiansService: approval issues the
  // ordinary guardian invitation through it, never a second path.
  imports: [GuardiansModule],
  controllers: [ParentJoinController, ParentJoinPublicController],
  providers: [ParentJoinService],
})
export class ParentJoinModule {}
