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
} from "@school-kit/types";
import type { AuthContext } from "../../common/auth/auth-context";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service";

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

export const HR_ONBOARDING_TEMPLATE = [
  "Sign employment contract",
  "Submit ID and certificates",
  "Bank, tax and pension details",
  "School email and system access",
  "Meet department head and buddy",
  "Safeguarding and handbook acknowledgement",
] as const;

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
    const school = await withTenant(authCtx.schoolId, (db) =>
      db.school.findFirst({ where: { id: authCtx.schoolId }, select: { plan: true } }));
    const plan = school?.plan ?? "FREE";
    if (plan !== "FREE") return { entitled: true, plan, source: "paid" };
    if (await this.switches.isOn(authCtx.schoolId, "hr")) {
      return { entitled: true, plan, source: "pioneer" };
    }
    return { entitled: false, plan, source: "none" };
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
}
