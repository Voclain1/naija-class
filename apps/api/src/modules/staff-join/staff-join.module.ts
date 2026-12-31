import { Module } from "@nestjs/common";

import { UsersModule } from "../users/users.module";
import { StaffJoinPublicController } from "./staff-join-public.controller";
import { StaffJoinController } from "./staff-join.controller";
import { StaffJoinService } from "./staff-join.service";

@Module({
  // UsersModule exports UsersService: approval issues the ordinary staff
  // invitation through it, never a second account-creation path.
  imports: [UsersModule],
  controllers: [StaffJoinController, StaffJoinPublicController],
  providers: [StaffJoinService],
})
export class StaffJoinModule {}
