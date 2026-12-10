import { Module } from "@nestjs/common";

import { AssessmentModule } from "../assessment/assessment.module";
import { AuthModule } from "../auth/auth.module";
import { AcademicChangesController } from "./academic-changes.controller";
import { AcademicChangesService } from "./academic-changes.service";

@Module({
  imports: [AuthModule, AssessmentModule],
  controllers: [AcademicChangesController],
  providers: [AcademicChangesService],
  exports: [AcademicChangesService],
})
export class AcademicChangesModule {}
