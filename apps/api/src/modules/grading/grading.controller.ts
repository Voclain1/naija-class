import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Ip,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import {
  GRADING_PRESETS,
  createGradingComponentSchema,
  replaceGradeBoundariesSchema,
  replaceGradingComponentsSchema,
  updateGradeBoundarySchema,
  updateGradingComponentSchema,
  updateGradingSchemeSchema,
  type CreateGradingComponentInput,
  type GradeBoundaryDto,
  type GradingComponentDto,
  type GradingPresetDto,
  type GradingRevisionDto,
  type GradingSchemeDto,
  type ReplaceGradeBoundariesInput,
  type ReplaceGradingComponentsInput,
  type UpdateGradeBoundaryInput,
  type UpdateGradingComponentInput,
  type UpdateGradingSchemeInput,
} from "@school-kit/types";
import type { Request } from "express";

import type { AuthContext } from "../../common/auth/auth-context";
import { AuthGuard } from "../../common/auth/auth.guard";
import { CurrentUser } from "../../common/auth/current-user.decorator";
import { Permissions } from "../../common/auth/permissions.decorator";
import { PermissionsGuard } from "../../common/auth/permissions.guard";
import { ZodValidationPipe } from "../../common/zod-validation.pipe";
import { GradingService } from "./grading.service";

// Grading config writes are owner/admin/Principal/Head Teacher/Exam Officer
// (Sprint 3 defaults, Voclain 2026-12-18): every handler carries a grading-*
// permission (PermissionsGuard, slice-9 rollup) — write permissions are in
// exactly those bundles, while the HOD and deputies hold read-only grading
// permissions and can never change the scheme. The service re-checks the
// live role (GRADING_SCHEME_WRITE_ROLES / _READ_ROLES) as defense-in-depth,
// so a custom role holding a write permission still cannot write.

function reqContext(ip: string, req: Request) {
  return { ipAddress: ip, userAgent: req.header("user-agent") ?? null };
}

@Controller("grading-scheme")
@UseGuards(AuthGuard, PermissionsGuard)
export class GradingSchemeController {
  constructor(private readonly service: GradingService) {}

  @Get()
  @Permissions("grading-scheme.read")
  async getScheme(
    @CurrentUser() authCtx: AuthContext,
    @Query("termId", new ParseUUIDPipe({ optional: true })) termId?: string,
    @Query("classLevelId", new ParseUUIDPipe({ optional: true })) classLevelId?: string,
    @Query("subjectId", new ParseUUIDPipe({ optional: true })) subjectId?: string,
  ): Promise<GradingSchemeDto> {
    return this.service.getScheme(authCtx, termId, { classLevelId, subjectId });
  }

  // Every revision the school has had, newest first (the scheme's version history).
  @Get("revisions")
  @Permissions("grading-scheme.update")
  async listRevisions(@CurrentUser() authCtx: AuthContext): Promise<GradingRevisionDto[]> {
    return this.service.listRevisions(authCtx);
  }

  // Ready-made schemes the editor offers (Midterm 30 + Exam 70, CA 40 + Exam 60 …).
  @Get("presets")
  @Permissions("grading-scheme.read")
  presets(): readonly GradingPresetDto[] {
    return GRADING_PRESETS;
  }

  @Patch()
  @Permissions("grading-scheme.update")
  async updateScheme(
    @Body(new ZodValidationPipe(updateGradingSchemeSchema)) dto: UpdateGradingSchemeInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradingSchemeDto> {
    return this.service.updateScheme(authCtx, dto, reqContext(ip, req));
  }

  @Get("components")
  @Permissions("grading-component.read")
  async listComponents(@CurrentUser() authCtx: AuthContext): Promise<GradingComponentDto[]> {
    return this.service.listComponents(authCtx);
  }

  @Post("components")
  @HttpCode(201)
  @Permissions("grading-component.create")
  async createComponent(
    @Body(new ZodValidationPipe(createGradingComponentSchema)) dto: CreateGradingComponentInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradingComponentDto> {
    return this.service.createComponent(authCtx, dto, reqContext(ip, req));
  }

  // Bulk replace — the settings UI save path (sum-to-100 over the whole set).
  @Put("components")
  @Permissions("grading-component.update")
  async replaceComponents(
    @Body(new ZodValidationPipe(replaceGradingComponentsSchema)) dto: ReplaceGradingComponentsInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradingSchemeDto> {
    return this.service.replaceComponents(authCtx, dto, reqContext(ip, req));
  }

  @Patch("components/:id")
  @Permissions("grading-component.update")
  async updateComponent(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(updateGradingComponentSchema)) dto: UpdateGradingComponentInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradingComponentDto> {
    return this.service.updateComponent(authCtx, id, dto, reqContext(ip, req));
  }

  @Delete("components/:id")
  @HttpCode(204)
  @Permissions("grading-component.delete")
  async deleteComponent(
    @Param("id") id: string,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<void> {
    await this.service.deleteComponent(authCtx, id, reqContext(ip, req));
  }
}

@Controller("grade-boundaries")
@UseGuards(AuthGuard, PermissionsGuard)
export class GradeBoundariesController {
  constructor(private readonly service: GradingService) {}

  @Get()
  @Permissions("grade-boundary.read")
  async listBoundaries(@CurrentUser() authCtx: AuthContext): Promise<GradeBoundaryDto[]> {
    return this.service.listBoundaries(authCtx);
  }

  // Bulk replace — the settings UI save path (ranges tile 0..100).
  @Put()
  @Permissions("grade-boundary.update")
  async replaceBoundaries(
    @Body(new ZodValidationPipe(replaceGradeBoundariesSchema)) dto: ReplaceGradeBoundariesInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradeBoundaryDto[]> {
    return this.service.replaceBoundaries(authCtx, dto, reqContext(ip, req));
  }

  @Patch(":id")
  @Permissions("grade-boundary.update")
  async updateBoundary(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(updateGradeBoundarySchema)) dto: UpdateGradeBoundaryInput,
    @CurrentUser() authCtx: AuthContext,
    @Ip() ip: string,
    @Req() req: Request,
  ): Promise<GradeBoundaryDto> {
    return this.service.updateBoundary(authCtx, id, dto, reqContext(ip, req));
  }
}
