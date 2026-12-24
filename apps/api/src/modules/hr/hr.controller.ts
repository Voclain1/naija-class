import { Body, Controller, Delete, Get, Ip, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import {
  CreateHrDepartmentSchema,
  CreateHrDocumentSchema,
  CreateHrEmployeeSchema,
  CreateHrOnboardingTaskSchema,
  ExtendProbationSchema,
  ImportHrEmployeesSchema,
  UpdateHrDepartmentSchema,
  UpdateHrDocumentSchema,
  UpdateHrEmployeeSchema,
  UpdateHrOnboardingTaskSchema,
  type CreateHrDepartmentInput,
  type CreateHrDocumentInput,
  type CreateHrEmployeeInput,
  type CreateHrOnboardingTaskInput,
  type ExtendProbationInput,
  type ImportHrEmployeesInput,
  type UpdateHrDepartmentInput,
  type UpdateHrDocumentInput,
  type UpdateHrEmployeeInput,
  type UpdateHrOnboardingTaskInput,
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { AuthGuard } from "../../common/auth/auth.guard.js";
import { CurrentUser } from "../../common/auth/current-user.decorator.js";
import { Permissions } from "../../common/auth/permissions.decorator.js";
import { PermissionsGuard } from "../../common/auth/permissions.guard.js";
import { ZodValidationPipe } from "../../common/zod-validation.pipe.js";
import { HrService } from "./hr.service.js";

@Controller("hr")
@UseGuards(AuthGuard, PermissionsGuard)
export class HrController {
  constructor(private readonly service: HrService) {}

  @Get("entitlement")
  @Permissions("hr.read")
  entitlement(@CurrentUser() authCtx: AuthContext) {
    return this.service.entitlement(authCtx);
  }

  @Get("departments")
  @Permissions("hr.read")
  listDepartments(@CurrentUser() authCtx: AuthContext) {
    return this.service.listDepartments(authCtx);
  }

  @Post("departments")
  @Permissions("hr.manage")
  createDepartment(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrDepartmentSchema)) input: CreateHrDepartmentInput,
    @Ip() ip: string) {
    return this.service.createDepartment(authCtx, input, ip);
  }

  @Patch("departments/:id")
  @Permissions("hr.manage")
  updateDepartment(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpdateHrDepartmentSchema)) input: UpdateHrDepartmentInput,
    @Ip() ip: string) {
    return this.service.updateDepartment(authCtx, id, input, ip);
  }

  @Get("employees")
  @Permissions("hr.read")
  listEmployees(@CurrentUser() authCtx: AuthContext,
    @Query("q") q?: string, @Query("departmentId") departmentId?: string,
    @Query("status") status?: string) {
    return this.service.listEmployees(authCtx, { q, departmentId, status });
  }

  @Post("employees/import")
  @Permissions("hr.manage")
  importEmployees(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(ImportHrEmployeesSchema)) input: ImportHrEmployeesInput,
    @Ip() ip: string) {
    return this.service.importEmployees(authCtx, input.rows, ip);
  }

  @Post("employees")
  @Permissions("hr.manage")
  createEmployee(@CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrEmployeeSchema)) input: CreateHrEmployeeInput,
    @Ip() ip: string) {
    return this.service.createEmployee(authCtx, input, ip);
  }

  @Get("employees/:id")
  @Permissions("hr.read")
  getEmployee(@Param("id") id: string, @CurrentUser() authCtx: AuthContext) {
    return this.service.getEmployee(authCtx, id);
  }

  @Patch("employees/:id")
  @Permissions("hr.manage")
  updateEmployee(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpdateHrEmployeeSchema)) input: UpdateHrEmployeeInput,
    @Ip() ip: string) {
    return this.service.updateEmployee(authCtx, id, input, ip);
  }

  @Post("employees/:id/probation/confirm")
  @Permissions("hr.manage")
  confirmProbation(@Param("id") id: string, @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.confirmProbation(authCtx, id, ip);
  }

  @Post("employees/:id/probation/extend")
  @Permissions("hr.manage")
  extendProbation(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(ExtendProbationSchema)) input: ExtendProbationInput,
    @Ip() ip: string) {
    return this.service.extendProbation(authCtx, id, input.probationEndDate, ip);
  }

  @Post("employees/:id/documents")
  @Permissions("hr.manage")
  addDocument(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrDocumentSchema)) input: CreateHrDocumentInput,
    @Ip() ip: string) {
    return this.service.addDocument(authCtx, id, input, ip);
  }

  @Patch("employees/:id/documents/:documentId")
  @Permissions("hr.manage")
  updateDocument(@Param("id") id: string, @Param("documentId") documentId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpdateHrDocumentSchema)) input: UpdateHrDocumentInput,
    @Ip() ip: string) {
    return this.service.updateDocument(authCtx, id, documentId, input, ip);
  }

  @Delete("employees/:id/documents/:documentId")
  @Permissions("hr.manage")
  deleteDocument(@Param("id") id: string, @Param("documentId") documentId: string,
    @CurrentUser() authCtx: AuthContext, @Ip() ip: string) {
    return this.service.deleteDocument(authCtx, id, documentId, ip);
  }

  @Post("employees/:id/onboarding-tasks")
  @Permissions("hr.manage")
  addOnboardingTask(@Param("id") id: string, @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(CreateHrOnboardingTaskSchema)) input: CreateHrOnboardingTaskInput,
    @Ip() ip: string) {
    return this.service.addOnboardingTask(authCtx, id, input, ip);
  }

  @Patch("employees/:id/onboarding-tasks/:taskId")
  @Permissions("hr.manage")
  updateOnboardingTask(@Param("id") id: string, @Param("taskId") taskId: string,
    @CurrentUser() authCtx: AuthContext,
    @Body(new ZodValidationPipe(UpdateHrOnboardingTaskSchema)) input: UpdateHrOnboardingTaskInput,
    @Ip() ip: string) {
    return this.service.updateOnboardingTask(authCtx, id, taskId, input, ip);
  }
}
