import { Module } from "@nestjs/common";
import { EmailModule } from "../../common/email/email.module.js";
import { PioneerRemindersService } from "./pioneer-reminders.service.js";
@Module({ imports: [EmailModule], providers: [PioneerRemindersService] })
export class PlansModule {}
