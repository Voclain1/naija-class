import { Body, Controller, Get, HttpCode, Ip, Param, ParseUUIDPipe, Post, Put, Query, UseGuards } from "@nestjs/common";
import {
  admitApplicationSchema,
  bookAdmissionAssessmentSchema,
  recordAdmissionResultSchema,
  listAdmissionsSchema,
  offerAdmissionSchema,
  recordAdmissionAcceptanceSchema,
  rejectAdmissionSchema,
  setAdmissionOfficersSchema,
  updateAdmissionSettingsSchema,
  type AdmissionDetailDto,
  type AdmitApplicationInput,
  type AdmitApplicationResultDto,
  type BookAdmissionAssessmentInput,
  type RecordAdmissionResultInput,
  type OfferAdmissionInput,
  type RecordAdmissionAcceptanceInput,
  type RejectAdmissionInput,
  type StudentAdmissionDocumentsDto,
  type AdmissionListDto,
  type AdmissionOfficerDto,
  type AdmissionSettingsDto,
  type ListAdmissionsInput,
  type SetAdmissionOfficersInput,
  type UpdateAdmissionSettingsInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { AdmissionDecisionsService } from "./admission-decisions.service.js";
import { AdmissionsSettingsService } from "./admissions-settings.service.js";
import { AdmissionsService } from "./admissions.service.js";

// Phase 9 / CP7.1 — the school's side of admissions (docs/modules/phase-9.md
// §16.8). admission.read: owner, admin, the optional Admissions officer,
// school leadership and the Secretary. Settings and officers need
// admission.settings, which only owner and admin hold; the service
// re-checks the role on every call. CP7.2 + Sprint 3: review, assessment
// booking and recording the result need admission.review (leadership
// included, deputies too); offer/reject/withdraw/acceptance need
// admission.manage (owner, admin, Admissions officer); Admit, which
// creates the student, and a student's admission documents need
// admission.admit (owner, admin). Applicant document links stay
// owner/admin/Admissions-officer in the service, never leadership.
@Controller("admissions")
@UseGuards(AuthGuard, PermissionsGuard)
export class AdmissionsController {
  constructor(
    private readonly service: AdmissionsService,
    private readonly settings: AdmissionsSettingsService,
    private readonly decisions: AdmissionDecisionsService,
  ) {}

  @Get("settings")
  @Permissions("admission.settings")
  getSettings(@CurrentUser() authCtx: AuthContext): Promise<AdmissionSettingsDto> {
    return this.settings.get(authCtx);
  }

  @Put("settings")
  @Permissions("admission.settings")
  updateSettings(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(updateAdmissionSettingsSchema)) dto: UpdateAdmissionSettingsInput,
    @Ip() ip: string,
  ): Promise<AdmissionSettingsDto> {
    return this.settings.update(authCtx, dto, { ipAddress: ip });
  }

  @Get("officers")
  @Permissions("admission.settings")
  officers(@CurrentUser() authCtx: AuthContext): Promise<AdmissionOfficerDto[]> {
    return this.settings.officers(authCtx);
  }

  @Put("officers")
  @Permissions("admission.settings")
  setOfficers(
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(setAdmissionOfficersSchema)) dto: SetAdmissionOfficersInput,
    @Ip() ip: string,
  ): Promise<AdmissionOfficerDto[]> {
    return this.settings.setOfficers(authCtx, dto, { ipAddress: ip });
  }

  @Get("applications")
  @Permissions("admission.read")
  list(@CurrentUser() authCtx: AuthContext, @Query(new ZodValidationPipe(listAdmissionsSchema)) query: ListAdmissionsInput): Promise<AdmissionListDto> {
    return this.service.list(authCtx, query);
  }

  @Get("applications/:id")
  @Permissions("admission.read")
  get(@CurrentUser() authCtx: AuthContext, @Param("id", new ParseUUIDPipe()) id: string): Promise<AdmissionDetailDto> {
    return this.service.get(authCtx, id);
  }

  @Get("applications/:id/documents/:documentId/url")
  @Permissions("admission.read")
  documentUrl(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Param("documentId", new ParseUUIDPipe()) documentId: string,
    @Ip() ip: string,
  ): Promise<{ url: string }> {
    return this.service.documentUrl(authCtx, id, documentId, { ipAddress: ip });
  }

  @Post("applications/:id/review")
  @HttpCode(204)
  @Permissions("admission.review")
  async review(@CurrentUser() authCtx: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Ip() ip: string): Promise<void> {
    await this.decisions.review(authCtx, id, { ipAddress: ip });
  }

  @Put("applications/:id/assessment")
  @HttpCode(204)
  @Permissions("admission.review")
  async assessment(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(bookAdmissionAssessmentSchema)) dto: BookAdmissionAssessmentInput,
    @Ip() ip: string,
  ): Promise<void> {
    await this.decisions.bookAssessment(authCtx, id, dto, { ipAddress: ip });
  }

  @Put("applications/:id/result")
  @HttpCode(204)
  @Permissions("admission.review")
  async result(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(recordAdmissionResultSchema)) dto: RecordAdmissionResultInput,
    @Ip() ip: string,
  ): Promise<void> {
    await this.decisions.recordResult(authCtx, id, dto, { ipAddress: ip });
  }

  @Post("applications/:id/offer")
  @HttpCode(204)
  @Permissions("admission.manage")
  async offer(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(offerAdmissionSchema)) dto: OfferAdmissionInput,
    @Ip() ip: string,
  ): Promise<void> {
    await this.decisions.offer(authCtx, id, dto, { ipAddress: ip });
  }

  @Post("applications/:id/reject")
  @HttpCode(204)
  @Permissions("admission.manage")
  async reject(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(rejectAdmissionSchema)) dto: RejectAdmissionInput,
    @Ip() ip: string,
  ): Promise<void> {
    await this.decisions.reject(authCtx, id, dto, { ipAddress: ip });
  }

  @Post("applications/:id/withdraw")
  @HttpCode(204)
  @Permissions("admission.manage")
  async withdraw(@CurrentUser() authCtx: AuthContext, @Param("id", new ParseUUIDPipe()) id: string, @Ip() ip: string): Promise<void> {
    await this.decisions.withdraw(authCtx, id, { ipAddress: ip });
  }

  @Post("applications/:id/accept")
  @HttpCode(204)
  @Permissions("admission.manage")
  async accept(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(recordAdmissionAcceptanceSchema)) dto: RecordAdmissionAcceptanceInput,
    @Ip() ip: string,
  ): Promise<void> {
    await this.decisions.recordAcceptance(authCtx, id, dto, { ipAddress: ip });
  }

  @Post("applications/:id/admit")
  @Permissions("admission.admit")
  admit(
    @CurrentUser() authCtx: AuthContext,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(admitApplicationSchema)) dto: AdmitApplicationInput,
    @Ip() ip: string,
  ): Promise<AdmitApplicationResultDto> {
    return this.decisions.admit(authCtx, id, dto, { ipAddress: ip });
  }

  @Get("students/:studentId/documents")
  @Permissions("admission.admit")
  studentDocuments(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId", new ParseUUIDPipe()) studentId: string,
  ): Promise<StudentAdmissionDocumentsDto | null> {
    return this.service.studentDocuments(authCtx, studentId);
  }

  @Get("students/:studentId/documents/:documentId/url")
  @Permissions("admission.admit")
  studentDocumentUrl(
    @CurrentUser() authCtx: AuthContext,
    @Param("studentId", new ParseUUIDPipe()) studentId: string,
    @Param("documentId", new ParseUUIDPipe()) documentId: string,
    @Ip() ip: string,
  ): Promise<{ url: string }> {
    return this.service.studentDocumentUrl(authCtx, studentId, documentId, { ipAddress: ip });
  }
}
