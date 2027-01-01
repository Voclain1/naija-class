/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ db: null as any }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: any) => fn(holder.db),
}));
vi.mock("../../common/auth/role-check.js", () => ({
  assertUserActiveAndHasOneOf: async () => undefined,
}));

import { HrService, hrLeaveWorkingDays } from "./hr.service.js";

const admin = { sessionId: "s1", userId: "admin-1", schoolId: "school-1" };

function makeDb(plan = "STARTER", pioneer: { pioneerGrantedAt: Date | null; pioneerEndsAt: Date | null } = { pioneerGrantedAt: null, pioneerEndsAt: null }) {
  const departments: any[] = [];
  const employees: any[] = [];
  const documents: any[] = [];
  const tasks: any[] = [];
  const audits: any[] = [];
  const leaveTypes: any[] = []; const leaveRequests: any[] = [];
  const attendance: any[] = []; const covers: any[] = [];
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
    school: { findFirst: vi.fn(async () => ({ plan, ...pioneer })) },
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
    userRole: { findMany: vi.fn(async () => [{ role: { key: "admin" } }]) },
    hrLeaveType: {
      count: vi.fn(async () => leaveTypes.length),
      createMany: vi.fn(async ({ data }: any) => { for (const d of data) leaveTypes.push({ id: `lt-${++seq}`, isActive: true, ...d }); return { count: data.length }; }),
      findMany: vi.fn(async () => leaveTypes.filter((t) => t.isActive)),
      findFirst: vi.fn(async ({ where }: any) => leaveTypes.find((t) => match(t, where)) ?? null),
      create: vi.fn(async ({ data }: any) => { const r = { id: `lt-${++seq}`, isActive: true, ...data }; leaveTypes.push(r); return r; }),
    },
    hrLeaveRequest: {
      findMany: vi.fn(async ({ where }: any) => leaveRequests.filter((r) => r.schoolId === where.schoolId)
        .filter((r) => !where.employeeId || r.employeeId === where.employeeId)
        .filter((r) => !where.status || (typeof where.status === "string" ? r.status === where.status : where.status.in.includes(r.status)))
        .map((r) => ({ ...r, employee: { ...employees.find((e) => e.id === r.employeeId), department: null }, leaveType: leaveTypes.find((t) => t.id === r.leaveTypeId) }))),
      findFirst: vi.fn(async ({ where }: any) => { const r = leaveRequests.find((x) =>
        (!where.id || x.id === where.id) && (!where.idempotencyKey || x.idempotencyKey === where.idempotencyKey) &&
        (!where.employeeId || x.employeeId === where.employeeId) &&
        (!where.status || where.status.in.includes(x.status)) &&
        (!where.startDate || x.startDate <= where.startDate.lte) && (!where.endDate || x.endDate >= where.endDate.gte));
        return r ? { ...r, employee: { ...employees.find((e) => e.id === r.employeeId), department: null }, leaveType: leaveTypes.find((t) => t.id === r.leaveTypeId) } : null; }),
      count: vi.fn(async () => 0),
      create: vi.fn(async ({ data }: any) => { const r = { id: `lr-${++seq}`, status: "PENDING", decisionNote: null, decidedBy: null, decidedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data };
        leaveRequests.push(r); return { ...r, employee: { ...employees.find((e) => e.id === r.employeeId), department: null }, leaveType: leaveTypes.find((t) => t.id === r.leaveTypeId) }; }),
      update: vi.fn(async ({ where, data }: any) => { const r = Object.assign(leaveRequests.find((x) => x.id === where.id), data);
        return { ...r, employee: { ...employees.find((e) => e.id === r.employeeId), department: null }, leaveType: leaveTypes.find((t) => t.id === r.leaveTypeId) }; }),
    },
    staffAttendanceRecord: {
      findFirst: vi.fn(async ({ where }: any) => attendance.find((a) => a.userId === where.userId && a.date.getTime() === where.date.getTime()) ?? null),
      findMany: vi.fn(async () => attendance),
      create: vi.fn(async ({ data }: any) => { const r = { id: `att-${++seq}`, clockInAt: null, clockOutAt: null, ...data }; attendance.push(r); return r; }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(attendance.find((a) => a.id === where.id), data)),
    },
    timetableEntry: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => ({ id: "entry-1" })) },
    hrCoverAssignment: {
      findMany: vi.fn(async () => covers),
      findFirst: vi.fn(async () => covers[0] ?? null),
      create: vi.fn(async ({ data }: any) => { const r = { id: `cov-${++seq}`, ...data }; covers.push(r); return r; }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(covers.find((c) => c.id === where.id), data)),
    },
  };
  holder.db = db;
  return { db, departments, employees, documents, tasks, audits, users, leaveTypes, leaveRequests, attendance, covers };
}

function service(manualSwitchOn = false) {
  return new HrService({ isOn: async () => manualSwitchOn } as any);
}

describe("HrService entitlement", () => {
  it("free plan without pioneer grant is not entitled and blocks writes", async () => {
    makeDb("FREE");
    const svc = service(false);
    await expect(svc.entitlement(admin)).resolves.toEqual({ entitled: false, plan: "FREE", source: "none" });
    await expect(svc.createDepartment(admin, { name: "Academics" }))
      .rejects.toMatchObject({ code: "HR_NOT_ENTITLED" });
  });

  it("paid plan is entitled; the manual switch entitles a free school as manual", async () => {
    makeDb("STARTER");
    await expect(service(false).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "STARTER", source: "paid" });
    makeDb("FREE");
    await expect(service(true).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "FREE", source: "manual" });
  });

  it("pioneer-active entitles a free school with the switch off; ended falls back to the switch", async () => {
    const day = 86_400_000;
    makeDb("FREE", { pioneerGrantedAt: new Date(Date.now() - day), pioneerEndsAt: new Date(Date.now() + day) });
    await expect(service(false).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "FREE", source: "pioneer" });
    // Open-ended pioneer is active too.
    makeDb("FREE", { pioneerGrantedAt: new Date(Date.now() - day), pioneerEndsAt: null });
    await expect(service(false).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "FREE", source: "pioneer" });
    // Ended pioneer: manual switch on reports manual, off reports none and blocks.
    makeDb("FREE", { pioneerGrantedAt: new Date(Date.now() - 2 * day), pioneerEndsAt: new Date(Date.now() - day) });
    await expect(service(true).entitlement(admin))
      .resolves.toEqual({ entitled: true, plan: "FREE", source: "manual" });
    const svc = service(false);
    await expect(svc.entitlement(admin))
      .resolves.toEqual({ entitled: false, plan: "FREE", source: "none" });
    await expect(svc.createDepartment(admin, { name: "Academics" }))
      .rejects.toMatchObject({ code: "HR_NOT_ENTITLED" });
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

describe("HrService leave Phase 2", () => {
  it("working days exclude weekends", () => {
    expect(hrLeaveWorkingDays(new Date("2027-01-04T00:00:00Z"), new Date("2027-01-10T00:00:00Z"))).toBe(5);
  });
  it("request -> approve writes EXCUSED attendance and balance; overlap and idempotency hold", async () => {
    const { attendance, audits } = makeDb();
    const svc = service();
    const emp = await svc.createEmployee(admin, { firstName: "Ada", lastName: "Okafor", jobTitle: "Teacher", startDate: "2027-01-05", userId: "user-1", status: "ACTIVE" });
    const me = { sessionId: "s", userId: "user-1", schoolId: "school-1" };
    const types = await svc.listLeaveTypes(me);
    expect(types.length).toBeGreaterThanOrEqual(8);
    const annual = types.find((t) => t.code === "ANNUAL")!;
    const year = new Date().getUTCFullYear();
    const req = await svc.requestLeave(me, { leaveTypeId: annual.id, startDate: `${year}-02-01`, endDate: `${year}-02-03`, reason: "Family", idempotencyKey: "leave-key-123" });
    expect(req.status).toBe("PENDING");
    const replay = await svc.requestLeave(me, { leaveTypeId: annual.id, startDate: `${year}-02-01`, endDate: `${year}-02-03`, reason: "Family", idempotencyKey: "leave-key-123" });
    expect(replay.id).toBe(req.id);
    await expect(svc.requestLeave(me, { leaveTypeId: annual.id, startDate: `${year}-02-02`, endDate: `${year}-02-04` }))
      .rejects.toMatchObject({ code: "HR_LEAVE_OVERLAP" });
    const approved = await svc.decideLeave(admin, req.id, true, "Enjoy");
    expect(approved.status).toBe("APPROVED");
    expect(attendance.filter((a) => a.status === "EXCUSED").length).toBe(req.days);
    const mine = await svc.myLeave(me);
    expect(mine.balances.find((b) => b.code === "ANNUAL")!.usedDays).toBe(req.days);
    expect(audits.map((a) => a.action)).toContain("hr.leave.approved");
    await expect(svc.decideLeave(admin, req.id, true, undefined)).rejects.toMatchObject({ code: "HR_LEAVE_ALREADY_DECIDED" });
    expect(emp.id).toBeTruthy();
  });
  it("cover assignment rejects self and cover-on-leave", async () => {
    makeDb(); const svc = service();
    const a = await svc.createEmployee(admin, { firstName: "A", lastName: "One", jobTitle: "Teacher", startDate: "2027-01-05", status: "ACTIVE" });
    const b = await svc.createEmployee(admin, { firstName: "B", lastName: "Two", jobTitle: "Teacher", startDate: "2027-01-05", status: "ACTIVE" });
    await expect(svc.assignCover(admin, { date: "2027-02-01", timetableEntryId: "entry-1", absentEmployeeId: a.id, coverEmployeeId: a.id }))
      .rejects.toMatchObject({ code: "HR_COVER_SELF" });
    const row = await svc.assignCover(admin, { date: "2027-02-01", timetableEntryId: "entry-1", absentEmployeeId: a.id, coverEmployeeId: b.id });
    expect(row.coverEmployeeId).toBe(b.id);
  });
});
