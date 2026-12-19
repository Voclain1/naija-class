import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import { BehaviourService } from "./behaviour.service";

// Behaviour records (docs/modules/the-school-day.md Part C), against real
// Postgres.
//
// This is the most sensitive thing a school writes about a child, so the tests
// are about WHO may touch it, not about the happy path: a teacher confined to
// children they teach, a colleague unable to withdraw someone else's judgement,
// and no family surface existing at all.

const runId = Math.random().toString(36).slice(2, 8);
const reqCtx = { ipAddress: "127.0.0.1" };
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TODAY = new Date().toISOString().slice(0, 10);

function ctx(schoolId: string, userId: string) {
  return { sessionId: `sess-${runId}`, schoolId, userId };
}

describe("BehaviourService (integration)", () => {
  const service = new BehaviourService();
  const schoolIds = new Set<string>();

  let A: {
    schoolId: string;
    ownerId: string;
    teacherId: string;
    otherTeacherId: string;
    mine: string;
    notMine: string;
  };

  beforeAll(async () => {
    const signed = await new AuthService().signupOwner(
      {
        schoolName: `Behaviour ${runId}`,
        schoolSlug: `behaviour-${runId}`,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `behaviour-${runId}@example.test`,
        ownerPhone: `+23499${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    schoolIds.add(signed.school.id);
    const schoolId = signed.school.id;
    await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });

    A = await withTenant(schoolId, async (db) => {
      const year = await db.academicYear.create({
        data: { schoolId, label: `Y-${runId}`, startDate: day("2026-09-01"), endDate: day("2027-07-31") },
      });
      const term = await db.term.create({
        data: {
          schoolId,
          academicYearId: year.id,
          sequence: 1,
          name: "First Term",
          startDate: day("2026-09-01"),
          endDate: day("2026-12-11"),
          isCurrent: true,
        },
      });
      const level = await db.classLevel.findFirstOrThrow({ where: { schoolId }, orderBy: { orderIndex: "asc" } });
      const arm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "JSS1A", code: `bh-a-${runId}` },
        select: { id: true },
      });
      const otherArm = await db.classArm.create({
        data: { schoolId, classLevelId: level.id, name: "JSS1B", code: `bh-b-${runId}` },
        select: { id: true },
      });
      const subject = await db.subject.findFirstOrThrow({ where: { schoolId }, orderBy: { name: "asc" } });
      const teacherRole = await db.role.findFirstOrThrow({ where: { key: "teacher" }, select: { id: true } });

      const makeTeacher = async (email: string, firstName: string, armId: string | null) => {
        const user = await db.user.create({
          data: { schoolId, email, firstName, lastName: "Teacher" },
          select: { id: true },
        });
        await db.userRole.create({ data: { userId: user.id, roleId: teacherRole.id } });
        if (armId) {
          await db.teacherAssignment.create({
            data: {
              schoolId,
              teacherId: user.id,
              classArmId: armId,
              subjectId: subject.id,
              academicYearId: year.id,
              isActive: true,
            },
          });
        }
        return user.id;
      };

      const teacher = await makeTeacher(`bh-t-${runId}@example.test`, "Tunde", arm.id);
      // Teaches JSS1B — a real teacher at the school, with no connection to the
      // child in JSS1A.
      const otherTeacher = await makeTeacher(`bh-t2-${runId}@example.test`, "Ngozi", otherArm.id);

      const makeChild = async (name: string, armId: string) => {
        const student = await db.student.create({
          data: {
            schoolId,
            admissionNumber: `BH-${name}-${runId}`,
            firstName: name,
            lastName: "Pupil",
            dateOfBirth: day("2013-01-01"),
            gender: "FEMALE",
          },
          select: { id: true },
        });
        await db.enrollment.create({
          data: {
            schoolId,
            studentId: student.id,
            termId: term.id,
            academicYearId: year.id,
            classArmId: armId,
            status: "ENROLLED",
          },
        });
        return student.id;
      };

      return {
        schoolId,
        ownerId: signed.user.id,
        teacherId: teacher,
        otherTeacherId: otherTeacher,
        mine: await makeChild("Ada", arm.id),
        notMine: await makeChild("Bola", otherArm.id),
      };
    });
  });

  afterAll(async () => {
    for (const id of schoolIds) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    await basePrisma.$disconnect();
  });

  const record = (userId: string, over: Record<string, unknown> = {}) =>
    service.create(
      ctx(A.schoolId, userId),
      { studentId: A.mine, kind: "CONCERN", note: "Disrupted the lesson twice.", occurredOn: TODAY, ...over } as never,
      reqCtx,
    );

  describe("who may write one", () => {
    it("lets a teacher record for a child they teach", async () => {
      const row = await record(A.teacherId);
      expect(row.kind).toBe("CONCERN");
      expect(row.recordedByName).toBe("Tunde Teacher");
      expect(row.occurredOn).toBe(TODAY);
    });

    it("refuses a teacher for a child they do not teach", async () => {
      // A real teacher at the same school, with no connection to this child.
      await expect(record(A.otherTeacherId)).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("lets an owner record for any child", async () => {
      const row = await record(A.ownerId, { studentId: A.notMine, kind: "COMMENDATION", note: "Helped a new pupil." });
      expect(row.kind).toBe("COMMENDATION");
    });

    it("refuses a student who does not exist", async () => {
      await expect(
        record(A.ownerId, { studentId: "00000000-0000-4000-8000-000000000000" }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it("records the day it HAPPENED, not the day it was written", async () => {
      // A teacher writes up Friday's incident on Monday, and a record that
      // quietly claims Monday is one nobody can rely on in a meeting.
      const row = await record(A.teacherId, { occurredOn: "2026-09-18" });
      expect(row.occurredOn).toBe("2026-09-18");
    });
  });

  describe("C16 — both kinds, and only live ones are counted", () => {
    it("counts commendations and concerns separately", async () => {
      await record(A.ownerId, { studentId: A.mine, kind: "COMMENDATION", note: "Excellent homework." });
      const list = await service.listForStudent(ctx(A.schoolId, A.ownerId), { studentId: A.mine }, reqCtx);
      expect(list.commendations).toBeGreaterThan(0);
      expect(list.concerns).toBeGreaterThan(0);
    });

    it("keeps a withdrawn record visible but out of the counts", async () => {
      const row = await record(A.teacherId, { note: "Withdraw me." });
      const before = await service.listForStudent(ctx(A.schoolId, A.ownerId), { studentId: A.mine }, reqCtx);
      await service.withdraw(ctx(A.schoolId, A.teacherId), row.id, reqCtx);
      const after = await service.listForStudent(ctx(A.schoolId, A.ownerId), { studentId: A.mine }, reqCtx);

      // Still there — "it was written and taken back" is part of the history.
      expect(after.data.map((r) => r.id)).toContain(row.id);
      expect(after.data.find((r) => r.id === row.id)?.withdrawnAt).not.toBeNull();
      // But not counted as a concern any more.
      expect(after.concerns).toBe(before.concerns - 1);
    });
  });

  describe("withdrawing is not editing someone else's judgement", () => {
    it("refuses a teacher withdrawing a colleague's record", async () => {
      const theirs = await record(A.ownerId, { note: "The head wrote this." });
      await expect(service.withdraw(ctx(A.schoolId, A.teacherId), theirs.id, reqCtx)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    });

    it("only offers withdraw to the author or owner/admin", async () => {
      const row = await record(A.teacherId, { note: "Offer check." });
      const asTeacher = await service.listForStudent(ctx(A.schoolId, A.teacherId), { studentId: A.mine }, reqCtx);
      const asOwner = await service.listForStudent(ctx(A.schoolId, A.ownerId), { studentId: A.mine }, reqCtx);
      expect(asTeacher.data.find((r) => r.id === row.id)?.canWithdraw).toBe(true);
      expect(asOwner.data.find((r) => r.id === row.id)?.canWithdraw).toBe(true);
      const theirs = await record(A.ownerId, { note: "Not yours to withdraw." });
      const teacherView = await service.listForStudent(ctx(A.schoolId, A.teacherId), { studentId: A.mine }, reqCtx);
      expect(teacherView.data.find((r) => r.id === theirs.id)?.canWithdraw).toBe(false);
    });

    it("lets an admin withdraw anyone's", async () => {
      const mine = await record(A.teacherId, { note: "Admin removes this." });
      const out = await service.withdraw(ctx(A.schoolId, A.ownerId), mine.id, reqCtx);
      expect(out.withdrawnAt).not.toBeNull();
    });

    it("cannot be withdrawn twice", async () => {
      const row = await record(A.teacherId, { note: "Once only." });
      await service.withdraw(ctx(A.schoolId, A.teacherId), row.id, reqCtx);
      await expect(service.withdraw(ctx(A.schoolId, A.teacherId), row.id, reqCtx)).rejects.toBeInstanceOf(
        ConflictError,
      );
    });
  });

  describe("who may read one", () => {
    it("refuses a teacher reading a child they do not teach", async () => {
      await expect(
        service.listForStudent(ctx(A.schoolId, A.otherTeacherId), { studentId: A.mine }, reqCtx),
      ).rejects.toBeInstanceOf(ForbiddenError);
    });

    it("audits the READ, not only the write", async () => {
      // "Who has been looking at this child's record" is a question a school
      // may one day have to answer.
      await service.listForStudent(ctx(A.schoolId, A.ownerId), { studentId: A.mine }, reqCtx);
      const audit = await withTenant(A.schoolId, (db) =>
        db.auditLog.findFirstOrThrow({
          where: { action: "behaviour.read", entityId: A.mine },
          orderBy: { createdAt: "desc" },
          select: { userId: true },
        }),
      );
      expect(audit.userId).toBe(A.ownerId);
    });

    it("keeps the NOTE out of the audit log", async () => {
      const row = await record(A.teacherId, { note: "A sentence nobody should find twice." });
      const audit = await withTenant(A.schoolId, (db) =>
        db.auditLog.findFirstOrThrow({
          where: { action: "behaviour.create", entityId: row.id },
          select: { metadata: true },
        }),
      );
      // The log answers who wrote what KIND about whom. Repeating the text
      // would put the most sensitive sentence in the system in a second place
      // with a different retention.
      expect(JSON.stringify(audit.metadata)).not.toContain("nobody should find twice");
      expect(audit.metadata).toMatchObject({ kind: "CONCERN", studentId: A.mine });
    });
  });

  // Phase 9 / CP2.1 — points (docs/modules/phase-9.md §9 CP2-D1). The rules
  // first: the value is copied, the total counts only live records in the
  // term, nothing works with points off, and a teacher cannot manage them.
  describe("points", () => {
    const owner = () => ctx(A.schoolId, A.ownerId);
    let helping: { id: string };
    let late: { id: string };

    beforeAll(async () => {
      helping = await service.createCategory(owner(), { name: "Helping others", kind: "COMMENDATION", points: 2 }, reqCtx);
      late = await service.createCategory(owner(), { name: "Late to class", kind: "CONCERN", points: -1 }, reqCtx);
    });

    const scored = (over: Record<string, unknown>) =>
      service.create(
        owner(),
        { studentId: A.notMine, kind: "COMMENDATION", note: "Scored.", occurredOn: "2026-10-01", ...over } as never,
        reqCtx,
      );

    it("refuses a category while the school has points off", async () => {
      await service.updateSettings(owner(), { pointsEnabled: false }, reqCtx);
      await expect(scored({ categoryId: helping.id })).rejects.toBeInstanceOf(ConflictError);
      const list = await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx);
      // No misleading zero when the school does not use points.
      expect(list.termPoints).toBeNull();
    });

    it("copies the category's value, so a later change leaves old records alone", async () => {
      await service.updateSettings(owner(), { pointsEnabled: true }, reqCtx);
      const before = await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx);
      const row = await scored({ categoryId: helping.id });
      expect(row.points).toBe(2);
      expect(row.categoryName).toBe("Helping others");

      await service.updateCategory(owner(), helping.id, { points: 5 }, reqCtx);
      const after = await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx);
      expect(after.data.find((r) => r.id === row.id)?.points).toBe(2);
      expect(after.termPoints).toBe((before.termPoints ?? 0) + 2);
    });

    it("counts only live records dated inside the current term", async () => {
      const start = (await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx)).termPoints ?? 0;
      await scored({ kind: "CONCERN", categoryId: late.id }); // −1, in term
      await scored({ kind: "CONCERN", categoryId: late.id, occurredOn: "2026-08-20" }); // before the term
      const withdrawn = await scored({ kind: "CONCERN", categoryId: late.id });
      await service.withdraw(owner(), withdrawn.id, reqCtx);
      const list = await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx);
      expect(list.termPoints).toBe(start - 1);
    });

    it("refuses a category of the other kind", async () => {
      await expect(scored({ kind: "CONCERN", categoryId: helping.id })).rejects.toBeInstanceOf(ValidationError);
    });

    it("refuses a switched-off category", async () => {
      const old = await service.createCategory(owner(), { name: "Retired", kind: "COMMENDATION", points: 1 }, reqCtx);
      await service.updateCategory(owner(), old.id, { active: false }, reqCtx);
      await expect(scored({ categoryId: old.id })).rejects.toBeInstanceOf(NotFoundError);
    });

    it("keeps the sign with the kind when a value changes", async () => {
      await expect(service.updateCategory(owner(), late.id, { points: 3 }, reqCtx)).rejects.toBeInstanceOf(
        ValidationError,
      );
    });

    it("refuses a second category with the same name, whatever its case", async () => {
      await expect(
        service.createCategory(owner(), { name: "helping OTHERS", kind: "COMMENDATION", points: 1 }, reqCtx),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it("refuses a teacher managing categories or the switch", async () => {
      const teacher = ctx(A.schoolId, A.teacherId);
      await expect(
        service.createCategory(teacher, { name: "Mine", kind: "COMMENDATION", points: 1 }, reqCtx),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expect(service.updateCategory(teacher, helping.id, { points: 3 }, reqCtx)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(service.updateSettings(teacher, { pointsEnabled: false }, reqCtx)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    });

    it("lets a teacher read the categories, to offer them when writing", async () => {
      const settings = await service.getSettings(ctx(A.schoolId, A.teacherId));
      expect(settings.pointsEnabled).toBe(true);
      expect(settings.categories.map((c) => c.name)).toEqual(expect.arrayContaining(["Helping others", "Late to class"]));
      // Commendations first (C16).
      expect(settings.categories[0]?.kind).toBe("COMMENDATION");
    });

    it("lets a teacher score a child they teach", async () => {
      const row = await record(A.teacherId, { kind: "COMMENDATION", categoryId: helping.id, note: "Helped tidy up." });
      expect(row.points).toBe(5);
    });

    it("refuses another school's category (RLS)", async () => {
      const other = await new AuthService().signupOwner(
        {
          schoolName: `Behaviour other ${runId}`,
          schoolSlug: `behaviour-other-${runId}`,
          ownerFirstName: "Olu",
          ownerLastName: "Other",
          ownerEmail: `behaviour-other-${runId}@example.test`,
          ownerPhone: `+23498${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
          password: "Correct-Horse-9",
          ndprConsent: true,
        },
        { ipAddress: "127.0.0.1", userAgent: "vitest" },
      );
      schoolIds.add(other.school.id);
      await basePrisma.school.update({ where: { id: other.school.id }, data: { status: "ACTIVE", onboardingStep: 5 } });
      const theirs = await service.createCategory(
        ctx(other.school.id, other.user.id),
        { name: "Theirs", kind: "COMMENDATION", points: 3 },
        reqCtx,
      );
      await expect(scored({ categoryId: theirs.id })).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  // Phase 9 / CP2.2 — incidents (docs/modules/phase-9.md §9 CP2-D2).
  describe("incidents", () => {
    const owner = () => ctx(A.schoolId, A.ownerId);
    const teacher = () => ctx(A.schoolId, A.teacherId);
    const otherTeacher = () => ctx(A.schoolId, A.otherTeacherId);
    const countIncidents = () => withTenant(A.schoolId, (db) => db.behaviourIncident.count());

    it("writes one linked CONCERN record per student; a student's own note wins, else the description", async () => {
      const incident = await service.createIncident(
        owner(),
        {
          occurredOn: "2026-10-02",
          place: "Playground",
          description: "A fight over a football.",
          students: [{ studentId: A.mine, note: "Threw the first punch." }, { studentId: A.notMine }],
          witnessIds: [A.teacherId],
        },
        reqCtx,
      );
      expect(incident.place).toBe("Playground");
      expect(incident.students).toHaveLength(2);
      expect(incident.witnesses.map((w) => w.name)).toEqual(["Tunde Teacher"]);
      const notes = Object.fromEntries(incident.students.map((st) => [st.studentId, st.note]));
      expect(notes[A.mine]).toBe("Threw the first punch.");
      expect(notes[A.notMine]).toBe("A fight over a football.");

      const list = await service.listForStudent(owner(), { studentId: A.notMine }, reqCtx);
      const row = list.data.find((r) => r.incident?.id === incident.id);
      expect(row?.kind).toBe("CONCERN");
      expect(row?.incident?.place).toBe("Playground");
    });

    it("refuses a teacher naming a child they do not teach, and writes nothing", async () => {
      const before = await countIncidents();
      await expect(
        service.createIncident(
          teacher(),
          {
            occurredOn: "2026-10-02",
            place: "Corridor",
            description: "Shouting.",
            students: [{ studentId: A.mine }, { studentId: A.notMine }],
          },
          reqCtx,
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
      expect(await countIncidents()).toBe(before);
    });

    it("refuses a witness who is not staff at this school", async () => {
      await expect(
        service.createIncident(
          owner(),
          {
            occurredOn: "2026-10-02",
            place: "Hall",
            description: "Ran in the hall.",
            students: [{ studentId: A.mine }],
            witnessIds: ["00000000-0000-4000-8000-000000000000"],
          },
          reqCtx,
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("applies a concern category to every student, and refuses a commendation category", async () => {
      await service.updateSettings(owner(), { pointsEnabled: true }, reqCtx);
      const fighting = await service.createCategory(owner(), { name: "Fighting", kind: "CONCERN", points: -3 }, reqCtx);
      const incident = await service.createIncident(
        owner(),
        {
          occurredOn: "2026-10-03",
          place: "Field",
          description: "Pushing.",
          students: [{ studentId: A.mine }, { studentId: A.notMine }],
          categoryId: fighting.id,
        },
        reqCtx,
      );
      const records = await withTenant(A.schoolId, (db) =>
        db.behaviourRecord.findMany({ where: { incidentId: incident.id }, select: { points: true } }),
      );
      expect(records.map((r) => r.points)).toEqual([-3, -3]);

      const kind = await service.createCategory(owner(), { name: "Kindness", kind: "COMMENDATION", points: 1 }, reqCtx);
      await expect(
        service.createIncident(
          owner(),
          { occurredOn: "2026-10-03", place: "Field", description: "x", students: [{ studentId: A.mine }], categoryId: kind.id },
          reqCtx,
        ),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it("shows a teacher only the incidents they recorded or witnessed", async () => {
      const mineToSee = await service.createIncident(
        teacher(),
        { occurredOn: "2026-10-04", place: "Lab", description: "Broke a beaker.", students: [{ studentId: A.mine }] },
        reqCtx,
      );
      const witnessed = await service.createIncident(
        owner(),
        {
          occurredOn: "2026-10-04",
          place: "Gate",
          description: "Left early.",
          students: [{ studentId: A.notMine }],
          witnessIds: [A.otherTeacherId],
        },
        reqCtx,
      );

      const tunde = (await service.listIncidents(teacher(), {}, reqCtx)).data.map((i) => i.id);
      expect(tunde).toContain(mineToSee.id);
      expect(tunde).not.toContain(witnessed.id);

      const ngozi = (await service.listIncidents(otherTeacher(), {}, reqCtx)).data.map((i) => i.id);
      expect(ngozi).toContain(witnessed.id);
      expect(ngozi).not.toContain(mineToSee.id);

      await expect(service.getIncident(otherTeacher(), mineToSee.id, reqCtx)).rejects.toBeInstanceOf(NotFoundError);
      const all = (await service.listIncidents(owner(), { from: "2026-10-04", to: "2026-10-04" }, reqCtx)).data.map((i) => i.id);
      expect(all).toEqual(expect.arrayContaining([mineToSee.id, witnessed.id]));
    });

    it("withdraws the incident and every record in it; only the recorder or an admin may", async () => {
      const incident = await service.createIncident(
        owner(),
        {
          occurredOn: "2026-10-05",
          place: "Canteen",
          description: "Food thrown.",
          students: [{ studentId: A.mine }, { studentId: A.notMine }],
          witnessIds: [A.teacherId],
        },
        reqCtx,
      );
      // A witness may read it but not withdraw it.
      expect((await service.getIncident(teacher(), incident.id, reqCtx)).canWithdraw).toBe(false);
      await expect(service.withdrawIncident(teacher(), incident.id, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);

      const out = await service.withdrawIncident(owner(), incident.id, reqCtx);
      expect(out.withdrawnAt).not.toBeNull();
      const live = await withTenant(A.schoolId, (db) =>
        db.behaviourRecord.count({ where: { incidentId: incident.id, withdrawnAt: null } }),
      );
      expect(live).toBe(0);
      await expect(service.withdrawIncident(owner(), incident.id, reqCtx)).rejects.toBeInstanceOf(ConflictError);
    });

    it("keeps the description and notes out of the audit log", async () => {
      const incident = await service.createIncident(
        owner(),
        {
          occurredOn: "2026-10-06",
          place: "Library",
          description: "A description nobody should find twice.",
          students: [{ studentId: A.mine, note: "A note nobody should find twice." }],
        },
        reqCtx,
      );
      const audit = await withTenant(A.schoolId, (db) =>
        db.auditLog.findFirstOrThrow({ where: { action: "behaviour.incident.create", entityId: incident.id } }),
      );
      expect(JSON.stringify(audit.metadata)).not.toContain("nobody should find twice");
    });

    it("offers a teacher only their own classes and rosters", async () => {
      const options = await service.incidentOptions(teacher());
      expect(options.arms.map((a) => a.name)).toEqual(["JSS1A"]);
      expect(options.staff.map((s) => s.name)).toEqual(expect.arrayContaining(["Tunde Teacher", "Ngozi Teacher"]));

      const roster = await service.incidentRoster(teacher(), options.arms[0]!.id);
      expect(roster.students.map((st) => st.studentId)).toEqual([A.mine]);

      const all = await service.incidentOptions(owner());
      const otherArm = all.arms.find((a) => a.name === "JSS1B")!;
      await expect(service.incidentRoster(teacher(), otherArm.id)).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  // Sprint 3 deputy gates: a fresh user holding exactly these role keys.
  const userWithRoles = async (schoolId: string, keys: string[]) =>
    withTenant(schoolId, async (db) => {
      const user = await db.user.create({
        data: { schoolId, email: `sprint3-${keys.join("-")}-${runId}-${Math.random().toString(36).slice(2, 7)}@example.test`, firstName: "Sprint", lastName: "Three" },
        select: { id: true },
      });
      for (const key of keys) {
        const role = await db.role.findFirstOrThrow({ where: { key }, select: { id: true } });
        await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
      }
      return user.id;
    });

  describe("Sprint 3 deputies and counsellor", () => {
    it("a counsellor records for any child without teaching them, and withdraws only their own", async () => {
      const counsellor = await userWithRoles(A.schoolId, ["guidance_counsellor"]);
      const row = await record(counsellor, { studentId: A.notMine });
      const teachers = await record(A.teacherId);
      await expect(service.withdraw(ctx(A.schoolId, counsellor), teachers.id, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
      await service.withdraw(ctx(A.schoolId, counsellor), row.id, reqCtx);
    });

    it("a teacher who is also Vice Principal reads whole-school but writes/withdraws only as a teacher", async () => {
      const vice = await userWithRoles(A.schoolId, ["teacher", "vice_principal"]);
      const list = await service.listForStudent(ctx(A.schoolId, vice), { studentId: A.notMine }, reqCtx);
      expect(list.data.length).toBeGreaterThanOrEqual(0);
      await expect(record(vice, { studentId: A.notMine })).rejects.toBeInstanceOf(ForbiddenError);
      const teachers = await record(A.teacherId);
      await expect(service.withdraw(ctx(A.schoolId, vice), teachers.id, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

});
