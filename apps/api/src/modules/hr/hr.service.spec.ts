/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: any) => fn(holder.db),
}));

import { HrService } from "./hr.service.js";

const admin = { sessionId: "s1", userId: "admin-1", schoolId: "school-1" };

function makeDb(plan = "STARTER") {
  const departments: any[] = [];
  const employees: any[] = [];
  const documents: any[] = [];
  const tasks: any[] = [];
  const audits: any[] = [];
  const users: any[] = [
    { id: "user-1", schoolId: "school-1" },
    { id: "user-2", schoolId: "school-2" },
  ];
  let seq = 0;
  const withRelations = (e: any) => ({
    ...e,
    department: departments.find((d) => d.id === e.departmentId) ?? null,
    documents: documents.filter((d) => d.employeeId === e.id),
    onboardingTasks: tasks.filter((t) => t.employeeId === e.id),
  });
  const match = (row: any, where: any) => Object.entries(where).every(([k, v]) =>
    v === undefined || row[k] === v);
  const db: any = {
    school: { findFirst: vi.fn(async () => ({ plan })) },
    user: { findFirst: vi.fn(async ({ where }: any) => users.find((u) => match(u, where)) ?? null) },
    hrDepartment: {
      findMany: vi.fn(async () => departments.map((d) => ({
        ...d, _count: { employees: employees.filter((e) => e.departmentId === d.id).length } }))),
      findFirst: vi.fn(async ({ where }: any) => departments.find((d) => match(d, where)) ?? null),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `dept-${++seq}`, code: null, description: null, isActive: true,
          createdAt: new Date(), updatedAt: new Date(), ...data };
        departments.push(row); return row;
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(departments.find((d) => d.id === where.id), data)),
    },
    hrEmployee: {
      findMany: vi.fn(async ({ where }: any) => employees
        .filter((e) => e.schoolId === where.schoolId)
        .filter((e) => !where.departmentId || e.departmentId === where.departmentId)
        .filter((e) => !where.status || e.status === where.status)
        .map(withRelations)),
      findFirst: vi.fn(async ({ where, include }: any) => {
        const row = employees.find((e) => match(e, where));
        if (!row) return null;
        return include ? withRelations(row) : row;
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `emp-${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        employees.push(row); return row;
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(employees.find((e) => e.id === where.id), data)),
      count: vi.fn(async ({ where }: any) => employees.filter((e) => match(e, where)).length),
    },
    hrEmployeeDocument: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `doc-${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        documents.push(row); return row;
      }),
      createMany: vi.fn(async ({ data }: any) => { for (const d of data) documents.push({ id: `doc-${++seq}`, createdAt: new Date(), updatedAt: new Date(), reference: null, status: "PENDING", expiresAt: null, verifiedAt: null, notes: null, ...d }); return { count: data.length }; }),
      findFirst: vi.fn(async ({ where }: any) => documents.find((d) => match(d, where)) ?? null),
      update: vi.fn(async ({ where, data }: any) => Object.assign(documents.find((d) => d.id === where.id), data)),
      delete: vi.fn(async ({ where }: any) => { const i = documents.findIndex((d) => d.id === where.id); return documents.splice(i, 1)[0]; }),
    },
    hrOnboardingTask: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `task-${++seq}`, status: "PENDING", completedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        tasks.push(row); return row;
      }),
      createMany: vi.fn(async ({ data }: any) => { for (const t of data) tasks.push({ id: `task-${++seq}`, status: "PENDING", completedAt: null, description: null, createdAt: new Date(), updatedAt: new Date(), ...t }); return { count: data.length }; }),
      findFirst: vi.fn(async ({ where }: any) => tasks.find((t) => match(t, where)) ?? null),
      update: vi.fn(async ({ where, data }: any) => Object.assign(tasks.find((t) => t.id === where.id), data)),
      count: vi.fn(async ({ where }: any) => tasks.filter((t) => match(t, where)).length),
    },
    auditLog: { create: vi.fn(async ({ data }: any) => { audits.push(data); return data; }) },
  };
  holder.db = db;
  return { db, departments, employees, documents, tasks, audits, users };
}

function service(pioneer = false) {
  return new HrService({ isOn: async () => pioneer } as any);
}

describe("HrService entitlement", () => {
  it("free plan without pioneer grant is not entitled and blocks writes", async () => {
    makeDb("FREE");
    const svc = service(false);
    await expect(svc.entitlement(admin)).resolves.toEqual({ entitled: false, plan: "FREE", source: "none" });
    await expect(svc.createDepartment(admin, { name: "Academics" }))
      .rejects.toMatchObject({ code: "HR_NOT_ENTITLED" });
  });

  it("paid plan is entitled; pioneer switch entitles a free school", async () => {
    makeDb("STARTER");
    await expect(service(false).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "STARTER", source: "paid" });
    makeDb("FREE");
    await expect(service(true).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "FREE", source: "pioneer" });
  });
});

describe("HrService employees", () => {
  it("creates an employee with onboarding and document templates", async () => {
    const { audits } = makeDb();
    const svc = service();
    const dept = await svc.createDepartment(admin, { name: "Academics" });
    const emp = await svc.createEmployee(admin, {
      firstName: "Ada", lastName: "Okafor", jobTitle: "Teacher",
      startDate: "2027-01-05", email: "ada@example.test", departmentId: dept.id });
    expect(emp.fullName).toBe("Ada Okafor");
    expect(emp.departmentName).toBe("Academics");
    expect(emp.status).toBe("ONBOARDING");
    expect(emp.onboardingTotal).toBe(6);
    expect(emp.documentsTotal).toBe(4);
    expect(emp.probationEndDate).toBeTruthy();
    expect(audits.map((a) => a.action)).toContain("hr.employee.created");
    await expect(svc.createEmployee(admin, {
      firstName: "Ada", lastName: "Again", jobTitle: "Teacher",
      startDate: "2027-01-05", email: "ada@example.test" }))
      .rejects.toMatchObject({ code: "HR_EMPLOYEE_EXISTS" });
  });

  it("imports rows, creating departments by name and skipping duplicates", async () => {
    makeDb();
    const svc = service();
    const result = await svc.importEmployees(admin, [
      { firstName: "Bola", lastName: "Ade", jobTitle: "Bursar", startDate: "2027-01-05", email: "bola@example.test", departmentName: "Finance" },
      { firstName: "Bola", lastName: "Ade", jobTitle: "Bursar", startDate: "2027-01-05", email: "bola@example.test" },
      { firstName: "Chidi", lastName: "Eze", jobTitle: "Driver", startDate: "2027-01-05", departmentName: "Finance" },
    ]);
    expect(result.created).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.errors[0].row).toBe(2);
    const departments = await svc.listDepartments(admin);
    expect(departments).toHaveLength(1);
    expect(departments[0].employeeCount).toBe(2);
  });

  it("probation confirm and extend follow the rules", async () => {
    makeDb();
    const svc = service();
    const emp = await svc.createEmployee(admin, {
      firstName: "Funmi", lastName: "Bello", jobTitle: "Teacher",
      startDate: "2027-01-05", status: "PROBATION", probationEndDate: "2027-04-05" });
    await expect(svc.extendProbation(admin, emp.id, "2027-04-05"))
      .rejects.toMatchObject({ code: "HR_PROBATION_EXTENSION_INVALID" });
    const extended = await svc.extendProbation(admin, emp.id, "2027-05-05");
    expect(extended.status).toBe("PROBATION");
    const confirmed = await svc.confirmProbation(admin, emp.id);
    expect(confirmed.status).toBe("ACTIVE");
    expect(confirmed.probationConfirmedAt).toBeTruthy();
    await expect(svc.confirmProbation(admin, emp.id))
      .rejects.toMatchObject({ code: "HR_PROBATION_NOT_CONFIRMABLE" });
    // ACTIVE (just confirmed): extending must not drag them back to PROBATION.
    await expect(svc.extendProbation(admin, emp.id, "2027-06-05"))
      .rejects.toMatchObject({ code: "HR_PROBATION_NOT_EXTENDABLE" });
  });

  it("extendProbation rejects EXITED and SUSPENDED employees", async () => {
    makeDb();
    const svc = service();
    for (const status of ["EXITED", "SUSPENDED"] as const) {
      const emp = await svc.createEmployee(admin, {
        firstName: "Test", lastName: status, jobTitle: "Teacher",
        startDate: "2027-01-05", status, probationEndDate: "2027-04-05" });
      await expect(svc.extendProbation(admin, emp.id, "2027-05-05"))
        .rejects.toMatchObject({ code: "HR_PROBATION_NOT_EXTENDABLE" });
      const after = await svc.getEmployee(admin, emp.id);
      expect(after.status).toBe(status);
    }
  });

  it("managerId and userId must belong to this school, and nobody manages themself", async () => {
    makeDb();
    const svc = service();
    const manager = await svc.createEmployee(admin, {
      firstName: "Musa", lastName: "Manager", jobTitle: "Head Teacher",
      startDate: "2027-01-05", userId: "user-1" });
    expect(manager.userId).toBe("user-1");
    const report = await svc.createEmployee(admin, {
      firstName: "Ruth", lastName: "Report", jobTitle: "Teacher",
      startDate: "2027-01-05", managerId: manager.id });
    expect(report.managerId).toBe(manager.id);
    // Unknown manager, and a user from another school: both not found.
    await expect(svc.createEmployee(admin, {
      firstName: "X", lastName: "Y", jobTitle: "Teacher",
      startDate: "2027-01-05", managerId: "emp-elsewhere" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(svc.createEmployee(admin, {
      firstName: "X", lastName: "Y", jobTitle: "Teacher",
      startDate: "2027-01-05", userId: "user-2" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    // Update path: self-management and cross-school links are rejected too,
    // and clearing a link (null) stays allowed.
    await expect(svc.updateEmployee(admin, report.id, { managerId: report.id }))
      .rejects.toMatchObject({ code: "HR_MANAGER_SELF" });
    await expect(svc.updateEmployee(admin, report.id, { userId: "user-2" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const cleared = await svc.updateEmployee(admin, report.id, { managerId: null });
    expect(cleared.managerId).toBeNull();
  });

  it("documents verify and onboarding tasks complete", async () => {
    makeDb();
    const svc = service();
    const emp = await svc.createEmployee(admin, {
      firstName: "Garba", lastName: "Sani", jobTitle: "Guard", startDate: "2027-01-05" });
    const doc = emp.documents[0];
    const verified = await svc.updateDocument(admin, emp.id, doc.id, { status: "VERIFIED" });
    expect(verified.verifiedAt).toBeTruthy();
    const task = emp.onboardingTasks[0];
    const done = await svc.updateOnboardingTask(admin, emp.id, task.id, { status: "DONE" });
    expect(done.completedAt).toBeTruthy();
    const detail = await svc.getEmployee(admin, emp.id);
    expect(detail.documentsVerified).toBe(1);
    expect(detail.onboardingDone).toBe(1);
    const outsider = { sessionId: "s2", userId: "x", schoolId: "school-2" };
    await expect(svc.getEmployee(outsider, emp.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
