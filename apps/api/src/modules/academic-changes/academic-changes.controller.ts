import { Body, Controller, Get, Ip, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import {
  academicChangeListQuerySchema,
  executeAcademicChangeSchema,
  type AcademicChangeListQuery,
  type AcademicChangePreviewResponse,
  type AcademicOperationDto,
  type AcademicRestorePreview,
  type AcademicSnapshotDto,
  type ExecuteAcademicChangeInput,
  type GradingOverrideDto,
  type ReportCardRevisionHistoryDto,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { AcademicChangesService } from "./academic-changes.service";
import { AcademicExecutionService } from "./academic-execution.service";

// Every handler needs grading-scheme.update (owner/admin/Principal/Head
// Teacher/Exam Officer hold it; HOD and deputies do not), and the service
// re-checks the live role BY KIND (defence in depth): Principal/Head/Exam
// may run grading-scheme/boundary/override changes only — term, structure,
// enrolment, reopen and snapshot-restore changes stay owner/admin. A
// teacher can read the scheme but cannot see or run any of this.

function reqContext(ip: string, req: Request) {
  return { ipAddress: ip, userAgent: req.header("user-agent") ?? null };
}

@Controller("academic-changes")
@UseGuards(AuthGuard, PermissionsGuard)
export class AcademicChangesController {
  constructor(
    private readonly service: AcademicChangesService,
    private readonly execution: AcademicExecutionService,
  ) {}

  @Post("preview")
  @Permissions("grading-scheme.update")
  preview(
    @Body() dto: unknown,
    @CurrentUser() authCtx: AuthContext,
  ): Promise<AcademicChangePreviewResponse> {
    return this.service.preview(authCtx, dto);
  }

  @Get()
  @Permissions("grading-scheme.update")
  list(
    @Query(new ZodValidationPipe(academicChangeListQuerySchema)) query: AcademicChangeListQuery,
    @CurrentUser() authCtx: AuthContext,
  ): Promise<AcademicOperationDto[]> {
    return this.service.list(authCtx, query);
  }

  // Snapshot routes are declared before ":id" so "snapshots" is not read as an id.
  @Get("snapshots")
  @Permissions("grading-scheme.update")
  listSnapshots(@CurrentUser() authCtx: AuthContext): Promise<AcademicSnapshotDto[]> {
    return this.service.listSnapshots(authCtx);
  }

  @Get("snapshots/:snapshotId")
  @Permissions("grading-scheme.update")
  getSnapshot(@Param("snapshotId", new ParseUUIDPipe()) snapshotId: string, @CurrentUser() authCtx: AuthContext): Promise<AcademicSnapshotDto> {
    return this.service.getSnapshot(authCtx, snapshotId);
  }

  @Post("snapshots/:snapshotId/restore-preview")
  @Permissions("grading-scheme.update")
  previewRestore(@Param("snapshotId", new ParseUUIDPipe()) snapshotId: string, @CurrentUser() authCtx: AuthContext): Promise<AcademicRestorePreview> {
    return this.service.previewRestore(authCtx, snapshotId);
  }

  // Overrides, active or with their history (?history=1). Declared before ":id".
  @Get("grading-overrides")
  @Permissions("grading-scheme.update")
  gradingOverrides(@CurrentUser() authCtx: AuthContext, @Query("history") history?: string): Promise<GradingOverrideDto[]> {
    return this.service.listGradingOverrides(authCtx, { includeEnded: history === "1" || history === "true" });
  }

  // The saved versions of one report card, newest last. Declared before ":id".
  @Get("report-cards/:reportCardId/versions")
  @Permissions("grading-scheme.update")
  cardVersions(@Param("reportCardId", new ParseUUIDPipe()) reportCardId: string, @CurrentUser() authCtx: AuthContext): Promise<ReportCardRevisionHistoryDto> {
    return this.service.cardVersions(authCtx, reportCardId);
  }

  @Get(":id")
  @Permissions("grading-scheme.update")
  get(@Param("id", new ParseUUIDPipe()) id: string, @CurrentUser() authCtx: AuthContext): Promise<AcademicOperationDto> {
    return this.service.get(authCtx, id);
  }

  // Executes a grading change or a snapshot restore: whichever the preview was for.
  @Post(":id/execute")
  @Permissions("grading-scheme.update")
  execute(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(executeAcademicChangeSchema)) dto: ExecuteAcademicChangeInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<AcademicOperationDto> {
    return this.service.execute(authCtx, id, dto, reqContext(ip, req));
  }

  // Cancels a queued, staging or ready background change. Once its commit has begun it
  // cannot be cancelled (restore its snapshot instead).
  @Post(":id/cancel")
  @Permissions("grading-scheme.update")
  cancel(@Param("id", new ParseUUIDPipe()) id: string, @CurrentUser() authCtx: AuthContext): Promise<AcademicOperationDto> {
    return this.execution.cancel(authCtx, id);
  }
}
