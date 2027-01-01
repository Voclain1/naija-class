import { Injectable } from "@nestjs/common";
import { withTenant, type Prisma } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  type CreateHrDepartmentInput,
  type CreateHrDocumentInput,
  type CreateHrEmployeeInput,
  type CreateHrOnboardingTaskInput,
  type HrDepartmentDto,
  type HrEmployeeDetailDto,
  type HrEmployeeDto,
  type HrEntitlementDto,
  type HrImportResultDto,
  type UpdateHrDepartmentInput,
  type UpdateHrDocumentInput,
  type UpdateHrEmployeeInput,
  type UpdateHrOnboardingTaskInput,
  type AssignHrCoverInput,
  type CreateHrLeaveRequestInput,
  type CreateHrLeaveTypeInput,
  type HrAttendanceExceptionDto,
  type HrAwayTodayDto,
  type HrCoverLessonDto,
  type HrLeaveBalanceDto,
  type HrLeaveRequestDto,
  type HrLeaveTypeDto,
  type HrMyLeaveDto,
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service";
import { schoolEntitlement } from "../../common/plans/entitlement.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

export const HR_ONBOARDING_TEMPLATE = [
  "Sign employment contract",
  "Submit ID and certificates",
  "Bank, tax and pension details",
  "School email and system access",
  "Meet department head and buddy",
  "Safeguarding and handbook acknowledgement",
] as const;

export const HR_LEAVE_TYPE_TEMPLATE = [
  { name: "Annual leave", code: "ANNUAL", daysPerYear: 20, paid: true, carryOverCapDays: 5 },
  { name: "Sick leave", code: "SICK", daysPerYear: 10, paid: true, carryOverCapDays: 0 },
  { name: "Maternity leave", code: "MATERNITY", daysPerYear: 60, paid: true, carryOverCapDays: 0 },
  { name: "Paternity leave", code: "PATERNITY", daysPerYear: 5, paid: true, carryOverCapDays: 0 },
  { name: "Casual leave", code: "CASUAL", daysPerYear: 5, paid: true, carryOverCapDays: 0 },
  { name: "Study leave", code: "STUDY", daysPerYear: 10, paid: true, carryOverCapDays: 0 },
  { name: "Compassionate leave", code: "COMPASSIONATE", daysPerYear: 5, paid: true, carryOverCapDays: 0 },
  { name: "Unpaid leave", code: "UNPAID", daysPerYear: 30, paid: false, carryOverCapDays: 0 },
] as const;

/** Weekdays (Mon-Fri) inclusive; school holidays are not subtracted in v1. */
export function hrLeaveWorkingDays(start: Date, end: Date): number {
  let days = 0;
  for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
    const d = new Date(t).getUTCDay();
    if (d >= 1 && d <= 5) days += 1;
  }
  return days;
}

export const HR_DOCUMENT_TEMPLATE = [
  { type: "CONTRACT", title: "Signed employment contract" },
  { type: "ID", title: "Government ID" },
  { type: "CERTIFICATE", title: "Qualification certificates" },
  { type: "BANK", title: "Bank details" },
] as const;

@Injectable()
export class HrService {
  constructor(private readonly switches: FeatureSwitchesService) {}

  async entitlement(authCtx: AuthContext): Promise<HrEntitlementDto> {
    // Paid plan OR pioneer-active OR manual `hr` switch — the one rule in
    // common/plans/entitlement.ts, shared with payroll and Branches.
    return schoolEntitlement(
      () =>
        withTenant(authCtx.schoolId, (db) =>
          db.school.findFirst({
            where: { id: authCtx.schoolId },
            select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true },
          }),
        ),
      this.switches,
      authCtx.schoolId,
      "hr",
    );
  }

  private async assertEntitled(authCtx: AuthContext): Promise<void> {
    const entitlement = await this.entitlement(authCtx);
    if (!entitlement.entitled) {
      throw new ForbiddenError("HR_NOT_ENTITLED",
        "HR core is available on paid plans and for pioneer schools. Upgrade the school plan or ask the platform team to enable the pioneer HR grant.");
    }
  }

  private async audit(db: TenantDb, authCtx: AuthContext, ip: string | undefined,
    action: string, entityId: string, metadata: Record<string, string | number | null>) {
    await db.auditLog.create({ data: {
      schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: ip ?? null,
      action, entityType: "hr_employee", entityId, metadata,
    } });
  }

  private departmentDto(row: Prisma.HrDepartmentGetPayload<object>, employeeCount: number): HrDepartmentDto {
    return { id: row.id, name: row.name, code: row.code, description: row.description,
      isActive: row.isActive, employeeCount, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }

  async listDepartments(authCtx: AuthContext): Promise<HrDepartmentDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrDepartment.findMany({
        where: { schoolId: authCtx.schoolId }, orderBy: { name: "asc" },
        include: { _count: { select: { employees: true } } },
      });
      return rows.map((r) => this.departmentDto(r, r._count.employees));
    });
  }

  async createDepartment(authCtx: AuthContext, input: CreateHrDepartmentInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.hrDepartment.findFirst({
        where: { schoolId: authCtx.schoolId, name: input.name }, select: { id: true } });
      if (existing) throw new ConflictError("HR_DEPARTMENT_EXISTS", "A department with this name already exists");
      const row = await db.hrDepartment.create({ data: {
        schoolId: authCtx.schoolId, name: input.name,
        code: input.code ?? null, description: input.description ?? null } });
      await this.audit(db, authCtx, ip, "hr.department.created", row.id, { name: row.name });
      return this.departmentDto(row, 0);
    });
  }

  async updateDepartment(authCtx: AuthContext, id: string, input: UpdateHrDepartmentInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrDepartment.findFirst({ where: { id, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Department not found");
      const updated = await db.hrDepartment.update({ where: { id }, data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      } });
      await this.audit(db, authCtx, ip, "hr.department.updated", id, { name: updated.name });
      const count = await db.hrEmployee.count({ where: { schoolId: authCtx.schoolId, departmentId: id } });
      return this.departmentDto(updated, count);
    });
  }

  private employeeDto(row: Prisma.HrEmployeeGetPayload<{ include: ReturnType<HrService["employeeInclude"]> }>): HrEmployeeDto {
    const tasks = row.onboardingTasks ?? [];
    const docs = row.documents ?? [];
    return {
      id: row.id, userId: row.userId, employeeNumber: row.employeeNumber,
      firstName: row.firstName, lastName: row.lastName,
      fullName: `${row.firstName} ${row.lastName}`,
      email: row.email, phone: row.phone, jobTitle: row.jobTitle,
      departmentId: row.departmentId, departmentName: row.department?.name ?? null,
      managerId: row.managerId, employmentType: row.employmentType, status: row.status,
      startDate: row.startDate, probationEndDate: row.probationEndDate,
      probationConfirmedAt: row.probationConfirmedAt, exitDate: row.exitDate,
      emergencyContactName: row.emergencyContactName,
      emergencyContactPhone: row.emergencyContactPhone, address: row.address,
      onboardingDone: tasks.filter((t) => t.status === "DONE" || t.status === "SKIPPED").length,
      onboardingTotal: tasks.length,
      documentsVerified: docs.filter((d) => d.status === "VERIFIED").length,
      documentsTotal: docs.length,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  private employeeInclude() {
    return { department: { select: { name: true } },
      documents: { orderBy: { createdAt: "asc" as const } },
      onboardingTasks: { orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }] } };
  }


  private async detailDto(db: TenantDb, authCtx: AuthContext, id: string): Promise<HrEmployeeDetailDto> {
    const full = await db.hrEmployee.findFirst({
      where: { id, schoolId: authCtx.schoolId }, include: this.employeeInclude() });
    if (!full) throw new NotFoundError("Employee not found");
    return { ...this.employeeDto(full), documents: full.documents, onboardingTasks: full.onboardingTasks };
  }

  async listEmployees(authCtx: AuthContext, query: { q?: string; departmentId?: string; status?: string }) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrEmployee.findMany({
        where: { schoolId: authCtx.schoolId,
          ...(query.departmentId ? { departmentId: query.departmentId } : {}),
          ...(query.status ? { status: query.status as never } : {}),
          ...(query.q ? { OR: [
            { firstName: { contains: query.q, mode: "insensitive" as const } },
            { lastName: { contains: query.q, mode: "insensitive" as const } },
            { email: { contains: query.q, mode: "insensitive" as const } },
            { jobTitle: { contains: query.q, mode: "insensitive" as const } },
          ] } : {}),
        },
        include: this.employeeInclude(),
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        take: 500,
      });
      return rows.map((r) => this.employeeDto(r));
    });
  }

  async getEmployee(authCtx: AuthContext, id: string): Promise<HrEmployeeDetailDto> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployee.findFirst({
        where: { id, schoolId: authCtx.schoolId }, include: this.employeeInclude() });
      if (!row) throw new NotFoundError("Employee not found");
      return { ...this.employeeDto(row), documents: row.documents, onboardingTasks: row.onboardingTasks };
    });
  }

  private async resolveDepartmentId(db: TenantDb, authCtx: AuthContext,
    input: { departmentId?: string | null; departmentName?: string }): Promise<string | null> {
    if (input.departmentId) {
      const dept = await db.hrDepartment.findFirst({
        where: { id: input.departmentId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!dept) throw new NotFoundError("Department not found");
      return dept.id;
    }
    if (input.departmentName) {
      const existing = await db.hrDepartment.findFirst({
        where: { schoolId: authCtx.schoolId, name: input.departmentName }, select: { id: true } });
      if (existing) return existing.id;
      const created = await db.hrDepartment.create({
        data: { schoolId: authCtx.schoolId, name: input.departmentName } });
      return created.id;
    }
    return null;
  }

  // managerId / userId arrive as bare ids with no foreign key behind them
  // (hr_employees.manager_id / user_id are plain TEXT), so tenant scope is
  // enforced here: a manager must be an employee of THIS school and never
  // the employee themself; a linked user must belong to THIS school.
  // Anything else is "not found" — another school's ids are never confirmed.
  private async assertEmployeeLinks(db: TenantDb, authCtx: AuthContext,
    links: { managerId?: string | null; userId?: string | null }, selfId?: string) {
    if (links.managerId) {
      if (selfId && links.managerId === selfId) {
        throw new ConflictError("HR_MANAGER_SELF", "An employee cannot be their own manager");
      }
      const manager = await db.hrEmployee.findFirst({
        where: { id: links.managerId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!manager) throw new NotFoundError("Manager not found");
    }
    if (links.userId) {
      const user = await db.user.findFirst({
        where: { id: links.userId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!user) throw new NotFoundError("User not found");
    }
  }

  private async createEmployeeRow(db: TenantDb, authCtx: AuthContext, input: CreateHrEmployeeInput) {
    await this.assertEmployeeLinks(db, authCtx, input);
    if (input.email) {
      const dup = await db.hrEmployee.findFirst({
        where: { schoolId: authCtx.schoolId, email: input.email }, select: { id: true } });
      if (dup) throw new ConflictError("HR_EMPLOYEE_EXISTS", `An employee with email ${input.email} already exists`);
    }
    if (input.employeeNumber) {
      const dup = await db.hrEmployee.findFirst({
        where: { schoolId: authCtx.schoolId, employeeNumber: input.employeeNumber }, select: { id: true } });
      if (dup) throw new ConflictError("HR_EMPLOYEE_EXISTS", `Employee number ${input.employeeNumber} already exists`);
    }
    const departmentId = await this.resolveDepartmentId(db, authCtx, input);
    const startDate = new Date(`${input.startDate}T00:00:00.000Z`);
    const probationEndDate = input.probationEndDate
      ? new Date(`${input.probationEndDate}T00:00:00.000Z`)
      : new Date(startDate.getTime() + 90 * 24 * 60 * 60 * 1000);
    const row = await db.hrEmployee.create({ data: {
      schoolId: authCtx.schoolId, userId: input.userId ?? null,
      employeeNumber: input.employeeNumber ?? null,
      firstName: input.firstName, lastName: input.lastName,
      email: input.email ?? null, phone: input.phone ?? null,
      jobTitle: input.jobTitle, departmentId, managerId: input.managerId ?? null,
      employmentType: input.employmentType ?? "FULL_TIME",
      status: input.status ?? "ONBOARDING",
      startDate, probationEndDate,
      emergencyContactName: input.emergencyContactName ?? null,
      emergencyContactPhone: input.emergencyContactPhone ?? null,
      address: input.address ?? null,
    } });
    await db.hrOnboardingTask.createMany({ data: HR_ONBOARDING_TEMPLATE.map((title, i) => ({
      schoolId: authCtx.schoolId, employeeId: row.id, title, sortOrder: i,
      dueDate: new Date(startDate.getTime() + (i + 1) * 7 * 24 * 60 * 60 * 1000),
    })) });
    await db.hrEmployeeDocument.createMany({ data: HR_DOCUMENT_TEMPLATE.map((d) => ({
      schoolId: authCtx.schoolId, employeeId: row.id, type: d.type, title: d.title,
    })) });
    return row;
  }

  async createEmployee(authCtx: AuthContext, input: CreateHrEmployeeInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await this.createEmployeeRow(db, authCtx, input);
      await this.audit(db, authCtx, ip, "hr.employee.created", row.id,
        { name: `${row.firstName} ${row.lastName}`, jobTitle: row.jobTitle });
      return this.detailDto(db, authCtx, row.id);
    });
  }

  async updateEmployee(authCtx: AuthContext, id: string, input: UpdateHrEmployeeInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployee.findFirst({ where: { id, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Employee not found");
      await this.assertEmployeeLinks(db, authCtx, input, id);
      const departmentId = input.departmentId !== undefined || input.departmentName
        ? await this.resolveDepartmentId(db, authCtx, input) : undefined;
      const { departmentName: _ignored, startDate, probationEndDate, exitDate, ...rest } = input;
      const updated = await db.hrEmployee.update({ where: { id }, data: {
        ...rest,
        ...(departmentId !== undefined ? { departmentId } : {}),
        ...(startDate ? { startDate: new Date(`${startDate}T00:00:00.000Z`) } : {}),
        ...(probationEndDate ? { probationEndDate: new Date(`${probationEndDate}T00:00:00.000Z`) } : {}),
        ...(exitDate !== undefined ? { exitDate: exitDate ? new Date(`${exitDate}T00:00:00.000Z`) : null } : {}),
        ...(input.status === "EXITED" && !row.exitDate && exitDate === undefined
          ? { exitDate: new Date() } : {}),
      } });
      await this.audit(db, authCtx, ip, "hr.employee.updated", id,
        { status: updated.status, jobTitle: updated.jobTitle });
      return this.detailDto(db, authCtx, id);
    });
  }

  async importEmployees(authCtx: AuthContext, rows: CreateHrEmployeeInput[], ip?: string): Promise<HrImportResultDto> {
    await this.assertEntitled(authCtx);
    const result: HrImportResultDto = { created: 0, skipped: 0, errors: [], employeeIds: [] };
    for (const [index, row] of rows.entries()) {
      try {
        const created = await withTenant(authCtx.schoolId, (db) => this.createEmployeeRow(db, authCtx, row));
        result.created += 1;
        result.employeeIds.push(created.id);
      } catch (error) {
        result.skipped += 1;
        result.errors.push({ row: index + 1,
          message: error instanceof Error ? error.message : "Could not import this row" });
      }
    }
    await withTenant(authCtx.schoolId, (db) => this.audit(db, authCtx, ip, "hr.employees.imported",
      authCtx.schoolId, { created: result.created, skipped: result.skipped }));
    return result;
  }

  async confirmProbation(authCtx: AuthContext, id: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployee.findFirst({ where: { id, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Employee not found");
      if (row.status !== "PROBATION" && row.status !== "ONBOARDING") {
        throw new ConflictError("HR_PROBATION_NOT_CONFIRMABLE",
          `Probation cannot be confirmed for an employee who is ${row.status.toLowerCase()}`);
      }
      await db.hrEmployee.update({ where: { id }, data: {
        status: "ACTIVE", probationConfirmedAt: new Date() } });
      await this.audit(db, authCtx, ip, "hr.employee.probation_confirmed", id, { name: `${row.firstName} ${row.lastName}` });
      return this.detailDto(db, authCtx, id);
    });
  }

  async extendProbation(authCtx: AuthContext, id: string, probationEndDate: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployee.findFirst({ where: { id, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Employee not found");
      if (row.status !== "PROBATION" && row.status !== "ONBOARDING") {
        throw new ConflictError("HR_PROBATION_NOT_EXTENDABLE",
          `Probation cannot be extended for an employee who is ${row.status.toLowerCase()}`);
      }
      const next = new Date(`${probationEndDate}T00:00:00.000Z`);
      if (row.probationEndDate && next.getTime() <= row.probationEndDate.getTime()) {
        throw new ConflictError("HR_PROBATION_EXTENSION_INVALID",
          "The new probation end date must be after the current one");
      }
      await db.hrEmployee.update({ where: { id }, data: {
        status: "PROBATION", probationEndDate: next, probationConfirmedAt: null } });
      await this.audit(db, authCtx, ip, "hr.employee.probation_extended", id, { probationEndDate });
      return this.detailDto(db, authCtx, id);
    });
  }

  private async assertEmployee(db: TenantDb, authCtx: AuthContext, employeeId: string) {
    const row = await db.hrEmployee.findFirst({
      where: { id: employeeId, schoolId: authCtx.schoolId }, select: { id: true } });
    if (!row) throw new NotFoundError("Employee not found");
  }

  async addDocument(authCtx: AuthContext, employeeId: string, input: CreateHrDocumentInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.assertEmployee(db, authCtx, employeeId);
      const row = await db.hrEmployeeDocument.create({ data: {
        schoolId: authCtx.schoolId, employeeId, type: input.type ?? "OTHER",
        title: input.title, reference: input.reference ?? null,
        status: input.status ?? "PENDING",
        expiresAt: input.expiresAt ? new Date(`${input.expiresAt}T00:00:00.000Z`) : null,
        verifiedAt: input.status === "VERIFIED" ? new Date() : null,
        notes: input.notes ?? null } });
      await this.audit(db, authCtx, ip, "hr.document.added", employeeId, { title: row.title });
      return row;
    });
  }

  async updateDocument(authCtx: AuthContext, employeeId: string, documentId: string,
    input: UpdateHrDocumentInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployeeDocument.findFirst({
        where: { id: documentId, employeeId, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Document not found");
      const { expiresAt, ...rest } = input;
      const updated = await db.hrEmployeeDocument.update({ where: { id: documentId }, data: {
        ...rest,
        ...(expiresAt ? { expiresAt: new Date(`${expiresAt}T00:00:00.000Z`) } : {}),
        ...(input.status === "VERIFIED" ? { verifiedAt: new Date() } : {}),
        ...(input.status && input.status !== "VERIFIED" ? { verifiedAt: null } : {}),
      } });
      await this.audit(db, authCtx, ip, "hr.document.updated", employeeId,
        { title: updated.title, status: updated.status });
      return updated;
    });
  }

  async deleteDocument(authCtx: AuthContext, employeeId: string, documentId: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrEmployeeDocument.findFirst({
        where: { id: documentId, employeeId, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Document not found");
      await db.hrEmployeeDocument.delete({ where: { id: documentId } });
      await this.audit(db, authCtx, ip, "hr.document.deleted", employeeId, { title: row.title });
      return { deleted: true };
    });
  }

  async addOnboardingTask(authCtx: AuthContext, employeeId: string,
    input: CreateHrOnboardingTaskInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.assertEmployee(db, authCtx, employeeId);
      const count = await db.hrOnboardingTask.count({
        where: { schoolId: authCtx.schoolId, employeeId } });
      const row = await db.hrOnboardingTask.create({ data: {
        schoolId: authCtx.schoolId, employeeId, title: input.title,
        description: input.description ?? null,
        dueDate: input.dueDate ? new Date(`${input.dueDate}T00:00:00.000Z`) : null,
        sortOrder: count } });
      await this.audit(db, authCtx, ip, "hr.onboarding.task_added", employeeId, { title: row.title });
      return row;
    });
  }

  async updateOnboardingTask(authCtx: AuthContext, employeeId: string, taskId: string,
    input: UpdateHrOnboardingTaskInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrOnboardingTask.findFirst({
        where: { id: taskId, employeeId, schoolId: authCtx.schoolId } });
      if (!row) throw new NotFoundError("Onboarding task not found");
      const { dueDate, ...rest } = input;
      const updated = await db.hrOnboardingTask.update({ where: { id: taskId }, data: {
        ...rest,
        ...(dueDate !== undefined ? { dueDate: dueDate ? new Date(`${dueDate}T00:00:00.000Z`) : null } : {}),
        ...(input.status === "DONE" ? { completedAt: new Date() } : {}),
        ...(input.status && input.status !== "DONE" ? { completedAt: null } : {}),
      } });
      await this.audit(db, authCtx, ip, "hr.onboarding.task_updated", employeeId,
        { title: updated.title, status: updated.status });
      return updated;
    });
  }
  // ---- Phase 2: leave, cover, attendance exceptions, self-service ----
  private leaveTypeDto(r: { id: string; name: string; code: string; daysPerYear: number; paid: boolean; carryOverCapDays: number; isActive: boolean }): HrLeaveTypeDto {
    return { id: r.id, name: r.name, code: r.code, daysPerYear: r.daysPerYear, paid: r.paid, carryOverCapDays: r.carryOverCapDays, isActive: r.isActive };
  }
  private async ensureLeaveTypes(db: TenantDb, authCtx: AuthContext) {
    const count = await db.hrLeaveType.count({ where: { schoolId: authCtx.schoolId } });
    if (count === 0) {
      await db.hrLeaveType.createMany({ data: HR_LEAVE_TYPE_TEMPLATE.map((t) => ({ schoolId: authCtx.schoolId, ...t })), skipDuplicates: true });
    }
  }
  async listLeaveTypes(authCtx: AuthContext): Promise<HrLeaveTypeDto[]> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.ensureLeaveTypes(db, authCtx);
      const rows = await db.hrLeaveType.findMany({ where: { schoolId: authCtx.schoolId, isActive: true }, orderBy: { name: "asc" } });
      return rows.map((r) => this.leaveTypeDto(r));
    });
  }
  async createLeaveType(authCtx: AuthContext, input: CreateHrLeaveTypeInput, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.hrLeaveType.findFirst({ where: { schoolId: authCtx.schoolId, code: input.code }, select: { id: true } });
      if (existing) throw new ConflictError("HR_LEAVE_TYPE_EXISTS", "A leave type with this code already exists");
      const row = await db.hrLeaveType.create({ data: { schoolId: authCtx.schoolId, name: input.name, code: input.code, daysPerYear: input.daysPerYear, paid: input.paid ?? true, carryOverCapDays: input.carryOverCapDays ?? 0 } });
      await this.audit(db, authCtx, ip, "hr.leave_type.created", row.id, { code: row.code });
      return this.leaveTypeDto(row);
    });
  }
  private leaveInclude() {
    return { employee: { select: { firstName: true, lastName: true, department: { select: { name: true } } } }, leaveType: { select: { name: true, paid: true } } };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private leaveDto(r: any, overlapCount = 0): HrLeaveRequestDto {
    return { id: r.id, employeeId: r.employeeId, employeeName: `${r.employee.firstName} ${r.employee.lastName}`,
      departmentName: r.employee.department?.name ?? null, leaveTypeId: r.leaveTypeId,
      leaveTypeName: r.leaveType.name, paid: r.leaveType.paid, startDate: r.startDate, endDate: r.endDate,
      days: r.days, status: r.status, reason: r.reason, decisionNote: r.decisionNote,
      decidedBy: r.decidedBy, decidedAt: r.decidedAt, overlapCount, createdAt: r.createdAt, updatedAt: r.updatedAt };
  }
  private async balances(db: TenantDb, authCtx: AuthContext, employeeId: string): Promise<HrLeaveBalanceDto[]> {
    const year = new Date().getUTCFullYear();
    const types = await db.hrLeaveType.findMany({ where: { schoolId: authCtx.schoolId, isActive: true }, orderBy: { name: "asc" } });
    const reqs = await db.hrLeaveRequest.findMany({ where: { schoolId: authCtx.schoolId, employeeId,
      startDate: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) },
      status: { in: ["APPROVED", "PENDING"] } }, select: { leaveTypeId: true, days: true, status: true } });
    return types.map((t) => {
      const used = reqs.filter((r) => r.leaveTypeId === t.id && r.status === "APPROVED").reduce((a, r) => a + r.days, 0);
      const pending = reqs.filter((r) => r.leaveTypeId === t.id && r.status === "PENDING").reduce((a, r) => a + r.days, 0);
      return { leaveTypeId: t.id, name: t.name, code: t.code, paid: t.paid, entitledDays: t.daysPerYear,
        usedDays: used, pendingDays: pending, remainingDays: Math.max(0, t.daysPerYear - used - pending) };
    });
  }
  async myLeave(authCtx: AuthContext): Promise<HrMyLeaveDto> {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      await this.ensureLeaveTypes(db, authCtx);
      const employee = await db.hrEmployee.findFirst({ where: { schoolId: authCtx.schoolId, userId: authCtx.userId } });
      if (!employee) throw new NotFoundError("No HR employee profile is linked to your account yet. Ask the school admin to link it.");
      const [balances, requests, types] = await Promise.all([
        this.balances(db, authCtx, employee.id),
        db.hrLeaveRequest.findMany({ where: { schoolId: authCtx.schoolId, employeeId: employee.id }, include: this.leaveInclude(), orderBy: { createdAt: "desc" }, take: 100 }),
        db.hrLeaveType.findMany({ where: { schoolId: authCtx.schoolId, isActive: true }, orderBy: { name: "asc" } }),
      ]);
      return { employeeId: employee.id, employeeName: `${employee.firstName} ${employee.lastName}`,
        balances, requests: requests.map((r) => this.leaveDto(r)), types: types.map((t) => this.leaveTypeDto(t)) };
    });
  }
  async requestLeave(authCtx: AuthContext, input: CreateHrLeaveRequestInput, ip?: string) {
    await this.assertEntitled(authCtx);
    const start = new Date(`${input.startDate}T00:00:00.000Z`);
    const end = new Date(`${input.endDate}T00:00:00.000Z`);
    if (end < start) throw new ConflictError("HR_LEAVE_DATES_INVALID", "End date must be on or after the start date");
    const days = hrLeaveWorkingDays(start, end);
    if (days === 0) throw new ConflictError("HR_LEAVE_NO_WORKING_DAYS", "Those dates contain no working days (Mon-Fri)");
    return withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({ where: { schoolId: authCtx.schoolId, userId: authCtx.userId } });
      if (!employee) throw new NotFoundError("No HR employee profile is linked to your account yet. Ask the school admin to link it.");
      if (input.idempotencyKey) {
        // Own-record scope: a replay key can never surface another employee's request.
        const prior = await db.hrLeaveRequest.findFirst({ where: { schoolId: authCtx.schoolId, employeeId: employee.id, idempotencyKey: input.idempotencyKey }, include: this.leaveInclude() });
        if (prior) return this.leaveDto(prior); // idempotent replay: original wins
      }
      if (employee.status === "EXITED" || employee.status === "SUSPENDED") throw new ConflictError("HR_LEAVE_NOT_ELIGIBLE", "Leave cannot be requested for this employee status");
      const type = await db.hrLeaveType.findFirst({ where: { id: input.leaveTypeId, schoolId: authCtx.schoolId, isActive: true } });
      if (!type) throw new NotFoundError("Leave type not found");
      const clash = await db.hrLeaveRequest.findFirst({ where: { schoolId: authCtx.schoolId, employeeId: employee.id,
        status: { in: ["PENDING", "APPROVED"] }, startDate: { lte: end }, endDate: { gte: start } }, select: { id: true } });
      if (clash) throw new ConflictError("HR_LEAVE_OVERLAP", "You already have a pending or approved leave request covering those dates");
      const balance = (await this.balances(db, authCtx, employee.id)).find((b) => b.leaveTypeId === type.id);
      if (balance && days > balance.remainingDays && type.paid) {
        throw new ConflictError("HR_LEAVE_BALANCE", `Only ${balance.remainingDays} day(s) of ${type.name} remain this year`);
      }
      const row = await db.hrLeaveRequest.create({ data: { schoolId: authCtx.schoolId, employeeId: employee.id,
        leaveTypeId: type.id, startDate: start, endDate: end, days, reason: input.reason ?? null,
        idempotencyKey: input.idempotencyKey ?? null }, include: this.leaveInclude() });
      await this.audit(db, authCtx, ip, "hr.leave.requested", row.id, { employeeId: employee.id, days, type: type.code });
      return this.leaveDto(row);
    });
  }
  async cancelMyLeave(authCtx: AuthContext, id: string, ip?: string) {
    await this.assertEntitled(authCtx);
    return withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({ where: { schoolId: authCtx.schoolId, userId: authCtx.userId }, select: { id: true } });
      if (!employee) throw new NotFoundError("No HR employee profile is linked to your account yet");
      const row = await db.hrLeaveRequest.findFirst({ where: { id, schoolId: authCtx.schoolId, employeeId: employee.id }, include: this.leaveInclude() });
      if (!row) throw new NotFoundError("Leave request not found");
      if (row.status !== "PENDING") throw new ConflictError("HR_LEAVE_NOT_CANCELLABLE", "Only a pending request can be cancelled");
      const updated = await db.hrLeaveRequest.update({ where: { id }, data: { status: "CANCELLED" }, include: this.leaveInclude() });
      await this.audit(db, authCtx, ip, "hr.leave.cancelled", id, { employeeId: employee.id });
      return this.leaveDto(updated);
    });
  }
  async listLeaveRequests(authCtx: AuthContext, status?: string): Promise<HrLeaveRequestDto[]> {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrLeaveRequest.findMany({ where: { schoolId: authCtx.schoolId,
        ...(status ? { status: status as never } : {}) }, include: this.leaveInclude(),
        orderBy: [{ status: "asc" }, { startDate: "asc" }], take: 200 });
      const out: HrLeaveRequestDto[] = [];
      for (const r of rows) {
        const overlap = await db.hrLeaveRequest.count({ where: { schoolId: authCtx.schoolId, id: { not: r.id },
          status: "APPROVED", startDate: { lte: r.endDate }, endDate: { gte: r.startDate } } });
        out.push(this.leaveDto(r, overlap));
      }
      return out;
    });
  }
  async decideLeave(authCtx: AuthContext, id: string, approve: boolean, note: string | undefined, ip?: string) {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.hrLeaveRequest.findFirst({ where: { id, schoolId: authCtx.schoolId }, include: { ...this.leaveInclude(), employee: { select: { firstName: true, lastName: true, userId: true, department: { select: { name: true } } } } } });
      if (!row) throw new NotFoundError("Leave request not found");
      if (row.status !== "PENDING") throw new ConflictError("HR_LEAVE_ALREADY_DECIDED", "This request has already been decided");
      const mine = await db.hrEmployee.findFirst({ where: { schoolId: authCtx.schoolId, userId: authCtx.userId }, select: { id: true } });
      if (mine && mine.id === row.employeeId) {
        const roles = await db.userRole.findMany({ where: { userId: authCtx.userId }, select: { role: { select: { key: true } } } });
        if (!roles.some((r) => r.role.key === "owner" || r.role.key === "admin")) {
          throw new ForbiddenError("HR_LEAVE_SELF_APPROVE", "You cannot approve your own leave. Another approver must decide it.");
        }
      }
      const updated = await db.hrLeaveRequest.update({ where: { id }, data: {
        status: approve ? "APPROVED" : "REJECTED", decisionNote: note ?? null,
        decidedBy: authCtx.userId, decidedAt: new Date() }, include: this.leaveInclude() });
      if (approve && row.employee.userId) {
        // Feed the staff attendance register: EXCUSED for each working day,
        // never overwriting a real clock-in.
        for (let t = row.startDate.getTime(); t <= row.endDate.getTime(); t += 86400000) {
          const date = new Date(t); const dow = date.getUTCDay();
          if (dow < 1 || dow > 5) continue;
          const existing = await db.staffAttendanceRecord.findFirst({ where: { schoolId: authCtx.schoolId, userId: row.employee.userId, date }, select: { id: true, clockInAt: true } });
          if (!existing) {
            await db.staffAttendanceRecord.create({ data: { schoolId: authCtx.schoolId, userId: row.employee.userId, date, status: "EXCUSED", note: `Approved leave: ${row.leaveType.name}` } });
          } else if (!existing.clockInAt) {
            await db.staffAttendanceRecord.update({ where: { id: existing.id }, data: { status: "EXCUSED", note: `Approved leave: ${row.leaveType.name}` } });
          }
        }
      }
      await this.audit(db, authCtx, ip, approve ? "hr.leave.approved" : "hr.leave.rejected", id,
        { employeeId: row.employeeId, days: row.days });
      return this.leaveDto(updated);
    });
  }
  async awayToday(authCtx: AuthContext): Promise<HrAwayTodayDto[]> {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    return withTenant(authCtx.schoolId, async (db) => {
      const rows = await db.hrLeaveRequest.findMany({ where: { schoolId: authCtx.schoolId, status: "APPROVED",
        startDate: { lte: today }, endDate: { gte: today } }, include: this.leaveInclude(), orderBy: { startDate: "asc" } });
      return rows.map((r) => ({ employeeId: r.employeeId, employeeName: `${r.employee.firstName} ${r.employee.lastName}`,
        leaveTypeName: r.leaveType.name, startDate: r.startDate, endDate: r.endDate }));
    });
  }
  async attendanceExceptions(authCtx: AuthContext, dateStr?: string): Promise<HrAttendanceExceptionDto[]> {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    const date = dateStr ? new Date(`${dateStr}T00:00:00.000Z`) : new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
    return withTenant(authCtx.schoolId, async (db) => {
      const [records, employees, leaves] = await Promise.all([
        db.staffAttendanceRecord.findMany({ where: { schoolId: authCtx.schoolId, date } }),
        db.hrEmployee.findMany({ where: { schoolId: authCtx.schoolId, userId: { not: null } }, select: { userId: true, firstName: true, lastName: true } }),
        db.hrLeaveRequest.findMany({ where: { schoolId: authCtx.schoolId, status: "APPROVED", startDate: { lte: date }, endDate: { gte: date } }, include: this.leaveInclude() }),
      ]);
      const nameOf = (userId: string) => { const e = employees.find((x) => x.userId === userId); return e ? `${e.firstName} ${e.lastName}` : "Staff member"; };
      const out: HrAttendanceExceptionDto[] = [];
      for (const r of records) {
        if (r.status === "ABSENT") out.push({ kind: "ABSENT", userId: r.userId, employeeName: nameOf(r.userId), date: dateStr ?? date.toISOString().slice(0, 10), detail: "Marked absent" });
        else if (r.status === "LATE") out.push({ kind: "LATE", userId: r.userId, employeeName: nameOf(r.userId), date: dateStr ?? date.toISOString().slice(0, 10), detail: "Clocked in late" });
        else if (r.clockInAt && !r.clockOutAt && date.getTime() < Date.now() - 86400000) out.push({ kind: "NOT_CLOCKED_OUT", userId: r.userId, employeeName: nameOf(r.userId), date: dateStr ?? date.toISOString().slice(0, 10), detail: "Clocked in, no clock-out recorded" });
      }
      for (const l of leaves) out.push({ kind: "ON_LEAVE", userId: "", employeeName: `${l.employee.firstName} ${l.employee.lastName}`, date: dateStr ?? date.toISOString().slice(0, 10), detail: `On approved ${l.leaveType.name}` });
      return out;
    });
  }
  async coverLessons(authCtx: AuthContext, employeeId: string, dateStr: string): Promise<HrCoverLessonDto[]> {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    const date = new Date(`${dateStr}T00:00:00.000Z`);
    const dow = date.getUTCDay() === 0 ? 7 : date.getUTCDay();
    return withTenant(authCtx.schoolId, async (db) => {
      const employee = await db.hrEmployee.findFirst({ where: { id: employeeId, schoolId: authCtx.schoolId } });
      if (!employee) throw new NotFoundError("Employee not found");
      if (!employee.userId) return [];
      const entries = await db.timetableEntry.findMany({ where: { schoolId: authCtx.schoolId, dayOfWeek: dow,
        teachers: { some: { teacherId: employee.userId } } },
        include: { bellSlot: true, subject: { select: { name: true } }, timetable: { select: { classArm: { select: { name: true } } } } },
        orderBy: { bellSlot: { position: "asc" } } });
      const covers = await db.hrCoverAssignment.findMany({ where: { schoolId: authCtx.schoolId, date,
        timetableEntryId: { in: entries.map((e) => e.id) } }, include: { coverEmployee: { select: { firstName: true, lastName: true } } } });
      return entries.map((e) => { const c = covers.find((x) => x.timetableEntryId === e.id); return {
        entryId: e.id, date: dateStr, classArmName: e.timetable.classArm.name, subjectName: e.subject.name,
        slotLabel: e.bellSlot.label, startMinute: e.bellSlot.startMinute, endMinute: e.bellSlot.endMinute,
        coverEmployeeId: c?.coverEmployeeId ?? null,
        coverEmployeeName: c ? `${c.coverEmployee.firstName} ${c.coverEmployee.lastName}` : null }; });
    });
  }
  async assignCover(authCtx: AuthContext, input: AssignHrCoverInput, ip?: string) {
    await this.assertEntitled(authCtx);
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher"]);
    const date = new Date(`${input.date}T00:00:00.000Z`);
    return withTenant(authCtx.schoolId, async (db) => {
      if (input.absentEmployeeId === input.coverEmployeeId) throw new ConflictError("HR_COVER_SELF", "Cover teacher must be a different person");
      const [absent, cover, entry] = await Promise.all([
        db.hrEmployee.findFirst({ where: { id: input.absentEmployeeId, schoolId: authCtx.schoolId }, select: { id: true } }),
        db.hrEmployee.findFirst({ where: { id: input.coverEmployeeId, schoolId: authCtx.schoolId }, select: { id: true, status: true } }),
        db.timetableEntry.findFirst({ where: { id: input.timetableEntryId, schoolId: authCtx.schoolId }, select: { id: true } }),
      ]);
      if (!absent) throw new NotFoundError("Absent employee not found");
      if (!cover) throw new NotFoundError("Cover employee not found");
      if (!entry) throw new NotFoundError("Lesson not found");
      const coverOnLeave = await db.hrLeaveRequest.findFirst({ where: { schoolId: authCtx.schoolId, employeeId: input.coverEmployeeId,
        status: "APPROVED", startDate: { lte: date }, endDate: { gte: date } }, select: { id: true } });
      if (coverOnLeave) throw new ConflictError("HR_COVER_ON_LEAVE", "That teacher is on approved leave that day");
      const existing = await db.hrCoverAssignment.findFirst({ where: { schoolId: authCtx.schoolId, timetableEntryId: input.timetableEntryId, date } });
      const row = existing
        ? await db.hrCoverAssignment.update({ where: { id: existing.id }, data: { absentEmployeeId: input.absentEmployeeId, coverEmployeeId: input.coverEmployeeId, leaveRequestId: input.leaveRequestId ?? null, note: input.note ?? null, createdBy: authCtx.userId } })
        : await db.hrCoverAssignment.create({ data: { schoolId: authCtx.schoolId, date, timetableEntryId: input.timetableEntryId,
            absentEmployeeId: input.absentEmployeeId, coverEmployeeId: input.coverEmployeeId,
            leaveRequestId: input.leaveRequestId ?? null, note: input.note ?? null, createdBy: authCtx.userId } });
      await this.audit(db, authCtx, ip, "hr.cover.assigned", row.id, { date: input.date, coverEmployeeId: input.coverEmployeeId });
      return row;
    });
  }
}
