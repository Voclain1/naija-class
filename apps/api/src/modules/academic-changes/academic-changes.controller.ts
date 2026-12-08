import { Body, Controller, Get, Ip, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import {
  academicChangeListQuerySchema,
  executeAcademicChangeSchema,
  gradingChangeProposalSchema,
  type AcademicChangeListQuery,
  type AcademicChangePreviewResponse,
  type AcademicOperationDto,
  type AcademicRestorePreview,
  type AcademicSnapshotDto,
  type ExecuteAcademicChangeInput,
  type GradingChangeProposal,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { AcademicChangesService } from "./academic-changes.service";

// Owner and admin only: every handler needs grading-scheme.update, and the
// service re-checks the live role (defence in depth). A teacher can read the
// scheme but cannot see or run any of this.

function reqContext(ip: string, req: Request) {
  return { ipAddress: ip, userAgent: req.header("user-agent") ?? null };
}

@Controller("academic-changes")
@UseGuards(AuthGuard, PermissionsGuard)
export class AcademicChangesController {
  constructor(private readonly service: AcademicChangesService) {}

  @Post("preview")
  @Permissions("grading-scheme.update")
  preview(
    @Body(new ZodValidationPipe(gradingChangeProposalSchema)) dto: GradingChangeProposal,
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
}
