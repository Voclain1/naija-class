import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { basePrisma, withTenant } from "@school-kit/db";
import { ConflictError, ForbiddenError, NotFoundError, RateLimitError, ValidationError, type StartMessageInput } from "@school-kit/types";

import { AuthService } from "../auth/auth.service";
import type { EventNotification } from "../notifications/notification-dispatch.service";
import { MessageAlertsService } from "./message-alerts.service";
import { MessagesCloseService } from "./messages-close.service";
import { MessagesSettingsService } from "./messages-settings.service";
import { MessagesService } from "./messages.service";
import { hasSafeguardingWord } from "./safeguarding-words";
import { flaggedMessagesFor, lagosToday, unreadMessagesFor } from "./messages.shared";
import { PortalMessagesService } from "./portal-messages.service";

// Phase 9 / CP8.1 — private messaging (docs/modules/phase-9.md §17, owner's
// answers §17.8), against real Postgres.
//
// The rule the owner set, first: a parent writes to ONE recipient (the child's
// form or class teacher, the bursar, the principal or head teacher, the school
// admin, or the office), and ONLY that recipient, anyone it is passed to and
// anyone who has written in it see the conversation. No other member of
// staff, admins included. The office may start a conversation with a parent;
// teachers and bursars may not. A reply reaches the parent by push, else
// email, else SMS only with the school's SMS on, capped at 50 a day. Nothing
// anyone typed reaches an audit row.

const runId = Math.random().toString(36).slice(2, 8);
const reqCtx = { ipAddress: "127.0.0.1" };
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

function ctx(schoolId: string, userId: string) {
  return { sessionId: `sess-${runId}`, schoolId, userId };
}

class FakeDispatch {
  calls: EventNotification[] = [];
  channel: "PUSH" | "NONE" = "PUSH";
  async notifyOfEvent(req: EventNotification) {
    this.calls.push(req);
    return this.channel;
  }
}
class FakePreferences {
  channels = { email: true, sms: false, push: true };
  async getEnabledChannels() {
    return this.channels;
  }
}
class FakeEmail {
  isConfigured = true;
  sent: { to: string; subject: string; html: string }[] = [];
  async send(m: { to: string; subject: string; html: string }) {
    this.sent.push(m);
  }
}
class FakeTermii {
  isConfigured = true;
  sent: { to: string; message: string }[] = [];
  async legacyReadiness() { return { ready: true }; }
  async sendSms(to: string, message: string) {
    this.sent.push({ to, message });
  }
}

class FakeStorage {
  objects = new Map<string, Buffer>();
  private path(schoolId: string, key: { imageId: string; ext: string }) {
    return `${schoolId}/${key.imageId}.${key.ext}`;
  }
  async put(schoolId: string, key: { imageId: string; ext: string }, body: Buffer) {
    this.objects.set(this.path(schoolId, key), body);
  }
  async delete(schoolId: string, key: { imageId: string; ext: string }) {
    this.objects.delete(this.path(schoolId, key));
  }
  async signUrl(schoolId: string, key: { imageId: string; ext: string }) {
    return `https://files.test/${this.path(schoolId, key)}?ttl=300`;
  }
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from("%PDF-1.4 not an image");

interface Fixture {
  schoolId: string;
  schoolName: string;
  ownerId: string;
  adminId: string;
  formTeacherId: string;
  classTeacherId: string;
  otherTeacherId: string;
  bursarId: string;
  guardianId: string;
  guardianEmail: string;
  jssChildId: string;
  primaryChildId: string;
  otherGuardianId: string;
}

describe("Messaging (integration)", () => {
  const dispatch = new FakeDispatch();
  const preferences = new FakePreferences();
  const email = new FakeEmail();
  const termii = new FakeTermii();
  const alerts = new MessageAlertsService(dispatch as never, preferences as never, email as never, termii as never);
  const storage = new FakeStorage();
  const staff = new MessagesService(alerts, storage as never);
  const portal = new PortalMessagesService(alerts, storage as never);
  const settings = new MessagesSettingsService();
  const closer = new MessagesCloseService(storage as never);
  const schoolIds = new Set<string>();
  let A: Fixture;
  let B: Fixture;

  async function setUp(label: string): Promise<Fixture> {
    const slug = `msg-${label}-${runId}`;
    const schoolName = `Messages ${label} ${runId}`;
    const signed = await new AuthService().signupOwner(
      {
        schoolName,
        schoolSlug: slug,
        ownerFirstName: "Owen",
        ownerLastName: "Owner",
        ownerEmail: `msg-${label}-${runId}@example.test`,
        ownerPhone: `+23496${Math.floor(Math.random() * 100_000_000).toString().padStart(8, "0")}`,
        password: "Correct-Horse-9",
        ndprConsent: true,
      },
      { ipAddress: "127.0.0.1", userAgent: "vitest" },
    );
    const schoolId = signed.school.id;
    schoolIds.add(schoolId);
    await basePrisma.school.update({ where: { id: schoolId }, data: { status: "ACTIVE", onboardingStep: 5 } });
    return withTenant(schoolId, async (db) => {
      const role = async (key: string) => (await db.role.findFirstOrThrow({ where: { key }, select: { id: true } })).id;
      const staffUser = async (key: string, first: string) => {
        const user = await db.user.create({ data: { schoolId, email: `msg-${label}-${first}-${runId}@example.test`, firstName: first, lastName: "Staff" } });
        await db.userRole.create({ data: { userId: user.id, roleId: await role(key) } });
        return user.id;
      };
      const adminId = await staffUser("admin", "Ada");
      const formTeacherId = await staffUser("teacher", "Funke");
      const classTeacherId = await staffUser("teacher", "Chika");
      const otherTeacherId = await staffUser("teacher", "Tunde");
      const bursarId = await staffUser("bursar", "Bola");
      const year = await db.academicYear.create({ data: { schoolId, label: `Y-${runId}`, startDate: day("2025-09-01"), endDate: day("2099-07-31") } });
      const term = await db.term.create({
        data: { schoolId, academicYearId: year.id, sequence: 1, name: "This Term", startDate: day("2025-09-01"), endDate: day("2098-12-31"), isCurrent: true },
      });
      const jss = await db.classLevel.findFirstOrThrow({ where: { schoolId, stage: "JSS" }, orderBy: { orderIndex: "asc" } });
      const primary = await db.classLevel.findFirstOrThrow({ where: { schoolId, stage: "PRIMARY" }, orderBy: { orderIndex: "asc" } });
      const jssArm = await db.classArm.create({ data: { schoolId, classLevelId: jss.id, name: "JSS1 Blue", code: `mj-${label}-${runId}`, classTeacherId: formTeacherId } });
      const priArm = await db.classArm.create({ data: { schoolId, classLevelId: primary.id, name: "Primary 1 Red", code: `mp-${label}-${runId}`, classTeacherId } });
      const student = async (first: string, n: number) =>
        (await db.student.create({ data: { schoolId, admissionNumber: `M-${label}-${n}-${runId}`, firstName: first, lastName: "Okafor", dateOfBirth: day("2014-01-01"), gender: "FEMALE" } })).id;
      const jssChildId = await student("Ada", 1);
      const primaryChildId = await student("Ebere", 2);
      for (const [studentId, armId] of [[jssChildId, jssArm.id], [primaryChildId, priArm.id]] as const) {
        await db.enrollment.create({ data: { schoolId, studentId, termId: term.id, academicYearId: year.id, classArmId: armId } });
      }
      const guardianEmail = `parent-${label}-${runId}@example.test`;
      const guardian = await db.guardian.create({ data: { schoolId, firstName: "Ngozi", lastName: "Okafor", relationship: "MOTHER", phone: "08031234567", email: guardianEmail } });
      for (const studentId of [jssChildId, primaryChildId]) await db.studentGuardian.create({ data: { schoolId, studentId, guardianId: guardian.id, isPrimary: true } });
      const other = await db.guardian.create({ data: { schoolId, firstName: "Emeka", lastName: "Obi", relationship: "FATHER", phone: "08037654321" } });
      return {
        schoolId,
        schoolName,
        ownerId: signed.user.id,
        adminId,
        formTeacherId,
        classTeacherId,
        otherTeacherId,
        bursarId,
        guardianId: guardian.id,
        guardianEmail,
        jssChildId,
        primaryChildId,
        otherGuardianId: other.id,
      };
    });
  }

  const g = (f: Fixture, guardianId = f.guardianId) => ({ sessionId: `gs-${runId}`, schoolId: f.schoolId, guardianId });
  const write = (f: Fixture, input: Partial<StartMessageInput> & Pick<StartMessageInput, "recipient">) =>
    portal.start(g(f), { studentId: null, subject: "About homework", body: "Good morning. Please help.", imageIds: [], ...input }, reqCtx);
  const sees = async (f: Fixture, userId: string, threadId: string) =>
    (await staff.list(ctx(f.schoolId, userId), { box: "OPEN" })).items.some((t) => t.id === threadId);

  beforeAll(async () => {
    [A, B] = await Promise.all([setUp("a"), setUp("b")]);
  });

  beforeEach(async () => {
    // Each test starts with today's 5-a-day allowance: earlier conversations
    // are moved to yesterday (their last message keeps its time).
    await Promise.all([A, B].map((f) => withTenant(f.schoolId, (db) => db.messageThread.updateMany({ where: { schoolId: f.schoolId }, data: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } }))));
    dispatch.calls = [];
    dispatch.channel = "PUSH";
    preferences.channels = { email: true, sms: false, push: true };
    email.sent = [];
    termii.sent = [];
  });

  afterAll(async () => {
    for (const id of schoolIds) await basePrisma.school.delete({ where: { id } }).catch(() => undefined);
    await basePrisma.$disconnect();
  });

  // ── Recipients ───────────────────────────────────────────────────────────

  describe("whom a parent can write to", () => {
    it("a JSS child: the form teacher by name, the bursar, the school admin and the office; no principal until one is appointed", async () => {
      const options = await portal.recipients(g(A), A.jssChildId);
      expect(options.map((o) => o.recipient)).toEqual(["CLASS_TEACHER", "BURSAR", "ADMIN", "OFFICE"]);
      expect(options[0]).toMatchObject({ label: "Form teacher", name: "Funke Staff" });
      expect(options.find((o) => o.recipient === "OFFICE")!.label).toBe(`${A.schoolName} office`);
    });

    it("once appointed: the principal for a JSS child, the head teacher for a primary child, and both in general", async () => {
      await settings.setRoles(ctx(A.schoolId, A.ownerId), { principalIds: [A.otherTeacherId], headTeacherIds: [A.adminId], inboxOfficerIds: [] }, reqCtx);
      try {
        expect((await portal.recipients(g(A), A.jssChildId)).map((o) => o.recipient)).toContain("PRINCIPAL");
        expect((await portal.recipients(g(A), A.jssChildId)).map((o) => o.recipient)).not.toContain("HEAD_TEACHER");
        const primary = await portal.recipients(g(A), A.primaryChildId);
        expect(primary[0]).toMatchObject({ recipient: "CLASS_TEACHER", label: "Class teacher", name: "Chika Staff" });
        expect(primary.map((o) => o.recipient)).toEqual(["CLASS_TEACHER", "BURSAR", "HEAD_TEACHER", "ADMIN", "OFFICE"]);
        expect((await portal.recipients(g(A), null)).map((o) => o.recipient)).toEqual(["BURSAR", "PRINCIPAL", "HEAD_TEACHER", "ADMIN", "OFFICE"]);
      } finally {
        await settings.setRoles(ctx(A.schoolId, A.ownerId), { principalIds: [], headTeacherIds: [], inboxOfficerIds: [] }, reqCtx);
      }
    });

    it("a child who is not theirs, or another school's, is not found", async () => {
      await expect(portal.recipients(g(A), B.jssChildId)).rejects.toBeInstanceOf(NotFoundError);
      await expect(portal.recipients(g(A, A.otherGuardianId), A.jssChildId)).rejects.toBeInstanceOf(NotFoundError);
      await expect(write(A, { recipient: "CLASS_TEACHER", studentId: B.jssChildId })).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  // ── Who sees what ────────────────────────────────────────────────────────

  it("a message to the form teacher is seen by that teacher ONLY: not another teacher, the bursar, the admin or the owner", async () => {
    const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.jssChildId });
    expect(t.withLabel).toBe("Funke Staff, Form teacher");
    expect(await sees(A, A.formTeacherId, t.id)).toBe(true);
    for (const other of [A.otherTeacherId, A.bursarId, A.adminId, A.ownerId]) {
      expect(await sees(A, other, t.id), other).toBe(false);
      await expect(staff.get(ctx(A.schoolId, other), t.id)).rejects.toBeInstanceOf(NotFoundError);
    }
    // Only the form teacher is pushed, with no name on the lock screen.
    expect(dispatch.calls.map((c) => (c.principal as { userId: string }).userId)).toEqual([A.formTeacherId]);
    expect(dispatch.calls[0]!.body).toBe("New message from a parent.");
  });

  it("the teacher replies; the family sees who answered and 'Seen'; the reply is pushed, never its text", async () => {
    const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.primaryChildId, body: "Is there homework?" });
    expect((await portal.get(g(A), t.id)).seen).toBe(false);
    await staff.get(ctx(A.schoolId, A.classTeacherId), t.id);
    expect((await portal.get(g(A), t.id)).seen).toBe(true);
    dispatch.calls = [];
    await staff.reply(ctx(A.schoolId, A.classTeacherId), t.id, { body: "Yes, page 12.", imageIds: [] }, reqCtx);
    const fam = await portal.get(g(A), t.id);
    expect(fam.messages.map((m) => [m.author, m.body])).toEqual([
      ["You", "Is there homework?"],
      ["Chika Staff, Class teacher", "Yes, page 12."],
    ]);
    expect(dispatch.calls).toHaveLength(1);
    expect(dispatch.calls[0]!.principal).toEqual({ type: "GUARDIAN", guardianId: A.guardianId });
    expect(JSON.stringify(dispatch.calls[0])).not.toContain("page 12");
    expect(email.sent).toHaveLength(0);
  });

  it("passing on: the bursar then sees all of it, and the teacher who passed it keeps it; nobody else", async () => {
    const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.jssChildId, body: "Why is the fee higher?" });
    const passed = await staff.pass(ctx(A.schoolId, A.formTeacherId), t.id, { recipient: "BURSAR" }, reqCtx);
    expect(passed.addressedTo).toEqual(["Class teacher (Funke Staff)", "Bursar"]);
    expect(await sees(A, A.bursarId, t.id)).toBe(true);
    expect(await sees(A, A.formTeacherId, t.id)).toBe(true);
    expect(await sees(A, A.adminId, t.id)).toBe(false);
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "The bus fee was added.", imageIds: [] }, reqCtx);
    expect((await portal.get(g(A), t.id)).messages.at(-1)!.author).toBe("Bola Staff, Bursar");
    // A parent's next message reaches both.
    dispatch.calls = [];
    await portal.reply(g(A), t.id, { body: "Thank you.", imageIds: [] }, reqCtx);
    expect(dispatch.calls.map((c) => (c.principal as { userId: string }).userId).sort()).toEqual([A.bursarId, A.formTeacherId].sort());
  });

  it("the office: the owner and admins while no Inbox officer is appointed; only the officers once one is", async () => {
    const before = await write(A, { recipient: "OFFICE" });
    expect(await sees(A, A.adminId, before.id)).toBe(true);
    expect(await sees(A, A.ownerId, before.id)).toBe(true);
    await settings.setRoles(ctx(A.schoolId, A.adminId), { principalIds: [], headTeacherIds: [], inboxOfficerIds: [A.otherTeacherId] }, reqCtx);
    try {
      expect(await sees(A, A.otherTeacherId, before.id)).toBe(true);
      expect(await sees(A, A.adminId, before.id)).toBe(false);
      expect(await sees(A, A.ownerId, before.id)).toBe(false);
      const t = await staff.officeStart(ctx(A.schoolId, A.otherTeacherId), { guardianId: A.guardianId, studentId: A.jssChildId, subject: "PTA meeting", body: "Can you come on Friday?" }, reqCtx);
      const fam = await portal.get(g(A), t.id);
      expect(fam.messages[0]).toMatchObject({ author: `${A.schoolName} office`, body: "Can you come on Friday?" });
      expect(fam.withLabel).toBe(`${A.schoolName} office`);
    } finally {
      await settings.setRoles(ctx(A.schoolId, A.adminId), { principalIds: [], headTeacherIds: [], inboxOfficerIds: [] }, reqCtx);
    }
  });

  it("the school admin recipient reaches the owner and admins, not the office officers", async () => {
    const t = await write(A, { recipient: "ADMIN" });
    expect(await sees(A, A.ownerId, t.id)).toBe(true);
    expect(await sees(A, A.adminId, t.id)).toBe(true);
    expect(await sees(A, A.formTeacherId, t.id)).toBe(false);
  });

  it("teachers and bursars cannot start a conversation; only the office can", async () => {
    await expect(staff.officeStart(ctx(A.schoolId, A.formTeacherId), { guardianId: A.guardianId, studentId: null, subject: "Hi", body: "Hello" }, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(staff.officeStart(ctx(A.schoolId, A.bursarId), { guardianId: A.guardianId, studentId: null, subject: "Hi", body: "Hello" }, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(staff.officeStart(ctx(A.schoolId, A.adminId), { guardianId: B.guardianId, studentId: null, subject: "Hi", body: "Hello" }, reqCtx)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("a guardian sees only their own conversations; another school sees nothing", async () => {
    const t = await write(A, { recipient: "BURSAR" });
    expect((await portal.list(g(A, A.otherGuardianId))).items.some((i) => i.id === t.id)).toBe(false);
    await expect(portal.get(g(A, A.otherGuardianId), t.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(staff.get(ctx(B.schoolId, B.bursarId), t.id)).rejects.toBeInstanceOf(NotFoundError);
  });

  // ── Reaching the parent ──────────────────────────────────────────────────

  it("no app: the reply goes by email, saying nothing of the text", async () => {
    const t = await write(A, { recipient: "BURSAR" });
    dispatch.channel = "NONE";
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "Secret fee detail", imageIds: [] }, reqCtx);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.to).toBe(A.guardianEmail);
    expect(email.sent[0]!.html).not.toContain("Secret fee detail");
    expect(termii.sent).toHaveLength(0);
  });

  it("no app and no email: SMS only when the school's SMS is on, and never past 50 a day", async () => {
    const t = await write(A, { recipient: "BURSAR" });
    dispatch.channel = "NONE";
    preferences.channels = { email: false, sms: false, push: true };
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "One", imageIds: [] }, reqCtx);
    expect(termii.sent).toHaveLength(0);
    preferences.channels = { email: false, sms: true, push: true };
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "Two", imageIds: [] }, reqCtx);
    expect(termii.sent).toHaveLength(1);
    expect(termii.sent[0]!.message).not.toContain("Two");
    await withTenant(A.schoolId, (db) => db.messageSmsCounter.update({ where: { schoolId_day: { schoolId: A.schoolId, day: lagosToday() } }, data: { sent: 50 } }));
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "Three", imageIds: [] }, reqCtx);
    expect(termii.sent).toHaveLength(1);
  });

  // ── Read state, closing, limits, records ─────────────────────────────────

  it("unread counts on both sides, and the dashboard line", async () => {
    const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.jssChildId });
    const before = await withTenant(A.schoolId, (db) => unreadMessagesFor(db, A.schoolId, A.formTeacherId));
    expect(before).toBeGreaterThanOrEqual(1);
    await staff.get(ctx(A.schoolId, A.formTeacherId), t.id);
    expect(await withTenant(A.schoolId, (db) => unreadMessagesFor(db, A.schoolId, A.formTeacherId))).toBe(before - 1);
    await staff.reply(ctx(A.schoolId, A.formTeacherId), t.id, { body: "Noted.", imageIds: [] }, reqCtx);
    expect((await portal.list(g(A))).items.find((i) => i.id === t.id)!.unread).toBe(true);
    await portal.get(g(A), t.id);
    expect((await portal.list(g(A))).items.find((i) => i.id === t.id)!.unread).toBe(false);
  });

  it("a closed conversation takes no more messages; quiet ones close after 30 days", async () => {
    const t = await write(A, { recipient: "BURSAR" });
    await staff.close(ctx(A.schoolId, A.bursarId), t.id, reqCtx);
    await expect(portal.reply(g(A), t.id, { body: "Hello?", imageIds: [] }, reqCtx)).rejects.toBeInstanceOf(ConflictError);
    await expect(staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "Hi", imageIds: [] }, reqCtx)).rejects.toBeInstanceOf(ConflictError);

    const quiet = await write(B, { recipient: "BURSAR" });
    const fresh = await write(B, { recipient: "ADMIN" });
    await withTenant(B.schoolId, (db) => db.messageThread.update({ where: { id: quiet.id }, data: { lastMessageAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000) } }));
    expect(await closer.closeQuiet(new Date())).toBeGreaterThanOrEqual(1);
    expect((await portal.get(g(B), quiet.id)).status).toBe("CLOSED");
    expect((await portal.get(g(B), fresh.id)).status).toBe("OPEN");
  });

  it("a parent may start 5 conversations a day", async () => {
    for (let i = 0; i < 5; i += 1) await write(B, { recipient: "ADMIN" });
    await expect(write(B, { recipient: "ADMIN" })).rejects.toBeInstanceOf(RateLimitError);
  });

  it("marking handled shows who is on it", async () => {
    const t = await write(A, { recipient: "ADMIN" });
    const done = await staff.markHandled(ctx(A.schoolId, A.adminId), t.id, { handled: true }, reqCtx);
    expect(done.handledBy).toBe("Ada Staff");
    expect((await staff.markHandled(ctx(A.schoolId, A.adminId), t.id, { handled: false }, reqCtx)).handledBy).toBeNull();
  });

  it("nothing anyone typed reaches an audit row", async () => {
    const t = await write(A, { recipient: "BURSAR", subject: "SubjectXYZ", body: "BodyXYZ" });
    await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "ReplyXYZ", imageIds: [] }, reqCtx);
    const rows = await withTenant(A.schoolId, (db) => db.auditLog.findMany({ where: { entityId: t.id } }));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(rows)).not.toMatch(/XYZ/);
  });

  it("appointing is the admin's; a teacher cannot appoint", async () => {
    await expect(settings.staff(ctx(A.schoolId, A.formTeacherId))).rejects.toBeInstanceOf(ForbiddenError);
    const list = await settings.staff(ctx(A.schoolId, A.adminId));
    expect(list.find((s) => s.id === A.formTeacherId)).toMatchObject({ roles: ["Teacher"], principal: false });
  });

  it("appointment settings cannot bypass the staff authority matrix", async () => {
    const empty = { principalIds: [], headTeacherIds: [], inboxOfficerIds: [] };
    // Admin appointing the owner, another admin, or themselves: denied.
    await expect(settings.setRoles(ctx(A.schoolId, A.adminId), { ...empty, principalIds: [A.ownerId] }, reqCtx)).rejects.toMatchObject({ code: "PROTECTED_OWNER" });
    await expect(settings.setRoles(ctx(A.schoolId, A.adminId), { ...empty, principalIds: [A.adminId] }, reqCtx)).rejects.toMatchObject({ code: "SELF" });
    // Owner appointing an admin works. A legacy owner-principal (seeded
    // directly, as pre-matrix data could hold) is not re-judged while kept,
    // but omitting them is a removal and is denied.
    await settings.setRoles(ctx(A.schoolId, A.ownerId), { ...empty, principalIds: [A.adminId] }, reqCtx);
    const principalRoleId = await withTenant(A.schoolId, async (db) => {
      const role = await db.role.findFirstOrThrow({ where: { schoolId: null, key: "principal", isSystem: true }, select: { id: true } });
      await db.userRole.create({ data: { userId: A.ownerId, roleId: role.id } });
      return role.id;
    });
    await expect(settings.setRoles(ctx(A.schoolId, A.adminId), { ...empty, principalIds: [A.adminId] }, reqCtx)).rejects.toMatchObject({ code: "PROTECTED_OWNER" });
    const kept = await settings.setRoles(ctx(A.schoolId, A.adminId), { ...empty, principalIds: [A.ownerId, A.adminId, A.otherTeacherId] }, reqCtx);
    expect(kept.find((s) => s.id === A.otherTeacherId)).toMatchObject({ principal: true });
    // Cross-tenant wanted id is rejected and writes nothing.
    await expect(settings.setRoles(ctx(A.schoolId, A.ownerId), { ...empty, principalIds: [A.ownerId, A.adminId, A.otherTeacherId, B.otherTeacherId] }, reqCtx)).rejects.toBeInstanceOf(ValidationError);
    // Cleanup for later tests: legacy owner grant removed directly, the
    // rest through the governed path.
    await withTenant(A.schoolId, (db) => db.userRole.deleteMany({ where: { userId: A.ownerId, roleId: principalRoleId } }));
    await settings.setRoles(ctx(A.schoolId, A.ownerId), empty, reqCtx);
  });

  // ── CP8.2: photos, reports, flags, safeguarding words, deletion ─────────

  describe("photos on a message", () => {
    it("a parent stages up to 3 photos and sends them; whoever sees the conversation gets 5-minute links", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await portal.stageImage(g(A), PNG)).id);
      const t = await write(A, { recipient: "BURSAR", body: "", imageIds: ids });
      expect(t.messages[0]!.images.map((i) => i.id)).toEqual(ids);
      expect(t.messages[0]!.images[0]!.url).toMatch(/ttl=300/);
      const seen = await staff.get(ctx(A.schoolId, A.bursarId), t.id);
      expect(seen.messages[0]!.images).toHaveLength(3);
    });

    it("only images, at most 5 MB, typed by their bytes", async () => {
      await expect(portal.stageImage(g(A), PDF)).rejects.toBeInstanceOf(ValidationError);
      await expect(portal.stageImage(g(A), Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]))).rejects.toBeInstanceOf(ValidationError);
      await expect(portal.stageImage(g(A), undefined)).rejects.toBeInstanceOf(ValidationError);
    });

    it("a photo can be attached once, and only by the one who added it", async () => {
      const mine = (await portal.stageImage(g(A), PNG)).id;
      const theirs = (await staff.stageImage(ctx(A.schoolId, A.bursarId), PNG)).id;
      await expect(write(A, { recipient: "BURSAR", imageIds: [theirs] })).rejects.toBeInstanceOf(ValidationError);
      await expect(write(A, { recipient: "BURSAR", imageIds: [mine] })).resolves.toBeTruthy();
      await expect(write(A, { recipient: "BURSAR", imageIds: [mine] })).rejects.toBeInstanceOf(ValidationError);
      // Another school's guardian cannot use it either.
      await expect(write(B, { recipient: "ADMIN", imageIds: [theirs] })).rejects.toBeInstanceOf(ValidationError);
    });

    it("staff reply with a photo", async () => {
      const t = await write(A, { recipient: "BURSAR" });
      const img = (await staff.stageImage(ctx(A.schoolId, A.bursarId), PNG)).id;
      const after = await staff.reply(ctx(A.schoolId, A.bursarId), t.id, { body: "", imageIds: [img] }, reqCtx);
      expect(after.messages.at(-1)!.images.map((i) => i.id)).toEqual([img]);
      expect((await portal.get(g(A), t.id)).messages.at(-1)!.images).toHaveLength(1);
    });
  });

  describe("reports and flags open a conversation to the owner and admins", () => {
    it("a parent reports a conversation with the form teacher; the owner and admin now see it, and why; the teacher does not see why", async () => {
      const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.jssChildId });
      expect(await sees(A, A.adminId, t.id)).toBe(false);
      dispatch.calls = [];
      const reported = await portal.report(g(A), t.id, { note: "The tone was not right." }, reqCtx);
      expect(reported.reported).toBe(true);
      for (const who of [A.adminId, A.ownerId]) {
        const seen = await staff.get(ctx(A.schoolId, who), t.id);
        expect(seen.flag).toMatchObject({ reason: "REPORTED", label: "Reported by the parent", note: "The tone was not right." });
        expect(seen.canClearFlag).toBe(true);
      }
      const teacher = await staff.get(ctx(A.schoolId, A.formTeacherId), t.id);
      expect(teacher.flag).toBeNull();
      expect(teacher.canClearFlag).toBe(false);
      // Push to the owner and admin only; never the text.
      const pushed = dispatch.calls.filter((c) => c.eventType === "message.flagged").map((c) => (c.principal as { userId: string }).userId);
      expect(new Set(pushed)).toEqual(new Set([A.adminId, A.ownerId]));
      expect(JSON.stringify(dispatch.calls)).not.toMatch(/tone/);
      expect((await staff.list(ctx(A.schoolId, A.adminId), { box: "FLAGGED" })).items.map((i) => i.id)).toContain(t.id);
      expect(await withTenant(A.schoolId, (db) => flaggedMessagesFor(db, A.schoolId, A.adminId))).toBeGreaterThan(0);
      expect(await withTenant(A.schoolId, (db) => flaggedMessagesFor(db, A.schoolId, A.formTeacherId))).toBe(0);
      await expect(portal.report(g(A), t.id, {}, reqCtx)).rejects.toBeInstanceOf(ConflictError);
    });

    it("a member of staff flags; only an admin or the owner clears it, and the conversation goes back to its recipients", async () => {
      const t = await write(A, { recipient: "BURSAR" });
      const flagged = await staff.flag(ctx(A.schoolId, A.bursarId), t.id, {}, reqCtx);
      expect(flagged.flag).toBeNull(); // the bursar is not an admin
      expect((await portal.get(g(A), t.id)).reported).toBe(false); // the family is not told
      expect(await sees(A, A.adminId, t.id)).toBe(true); // open to the admins while flagged
      expect((await staff.list(ctx(A.schoolId, A.adminId), { box: "FLAGGED" })).items.find((i) => i.id === t.id)?.flag?.reason).toBe("STAFF_FLAG");
      await expect(staff.clearFlag(ctx(A.schoolId, A.bursarId), t.id, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
      const cleared = await staff.clearFlag(ctx(A.schoolId, A.adminId), t.id, reqCtx);
      expect(cleared.flag).toBeNull();
      await expect(staff.get(ctx(A.schoolId, A.adminId), t.id)).rejects.toBeInstanceOf(NotFoundError);
      expect(await sees(A, A.bursarId, t.id)).toBe(true);
    });

    it("another school's admin never sees a flagged conversation", async () => {
      const t = await write(A, { recipient: "BURSAR" });
      await portal.report(g(A), t.id, {}, reqCtx);
      await expect(staff.get(ctx(B.schoolId, B.adminId), t.id)).rejects.toBeInstanceOf(NotFoundError);
      expect((await staff.list(ctx(B.schoolId, B.adminId), { box: "FLAGGED" })).items.map((i) => i.id)).not.toContain(t.id);
    });
  });

  describe("safeguarding words", () => {
    it("the list matches whole words in English and Pidgin, not parts of words", () => {
      expect(hasSafeguardingWord("My son said a boy beat him at break")).toBe(true);
      expect(hasSafeguardingWord("Dem dey beat am for hostel")).toBe(true);
      expect(hasSafeguardingWord("She is being BULLIED")).toBe(true);
      expect(hasSafeguardingWord("talk of self harm")).toBe(true);
      expect(hasSafeguardingWord("Please help with homework")).toBe(false);
      expect(hasSafeguardingWord("The bullying-free week")).toBe(true);
      expect(hasSafeguardingWord("rapeseed oil for the canteen")).toBe(false);
    });

    it("a match never blocks: the message is sent, marked, the conversation flagged, and admins alerted without the text", async () => {
      dispatch.calls = [];
      email.sent = [];
      const t = await write(A, { recipient: "CLASS_TEACHER", studentId: A.primaryChildId, body: "Someone touched her in the bus" });
      expect(t.messages[0]!.body).toBe("Someone touched her in the bus");
      const seen = await staff.get(ctx(A.schoolId, A.adminId), t.id);
      expect(seen.flag?.reason).toBe("SAFEGUARDING_WORDS");
      expect(seen.safeguardingMessageIds).toEqual([t.messages[0]!.id]);
      expect((await staff.get(ctx(A.schoolId, A.classTeacherId), t.id)).safeguardingMessageIds).toEqual([]);
      const flagPush = dispatch.calls.filter((c) => c.eventType === "message.flagged");
      expect(flagPush.length).toBe(2);
      expect(JSON.stringify(flagPush)).not.toMatch(/touched|bus/);
      expect(email.sent.some((m) => m.subject === "A conversation with a parent was flagged")).toBe(true);
      expect(JSON.stringify(email.sent)).not.toMatch(/touched|bus/);
      // The family is not told the school's system flagged it.
      expect((await portal.get(g(A), t.id)).reported).toBe(false);
    });
  });

  describe("deletion", () => {
    it("closed conversations are deleted two years after closing with their photos, unless flagged; unsent photos after a day", async () => {
      const img = (await portal.stageImage(g(B), PNG)).id;
      const old = await write(B, { recipient: "ADMIN", imageIds: [img] });
      const kept = await write(B, { recipient: "ADMIN" });
      await portal.report(g(B), kept.id, {}, reqCtx);
      const longAgo = new Date(Date.now() - 731 * 24 * 60 * 60 * 1000);
      await withTenant(B.schoolId, (db) => db.messageThread.updateMany({ where: { id: { in: [old.id, kept.id] } }, data: { status: "CLOSED", closedAt: longAgo } }));
      const stale = (await portal.stageImage(g(B), PNG)).id;
      const fresh = (await portal.stageImage(g(B), PNG)).id;
      await withTenant(B.schoolId, (db) => db.messageImage.update({ where: { id: stale }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } }));

      const done = await closer.deleteOld(new Date());
      expect(done.threads).toBeGreaterThanOrEqual(1);
      await expect(portal.get(g(B), old.id)).rejects.toBeInstanceOf(NotFoundError);
      expect((await portal.get(g(B), kept.id)).status).toBe("CLOSED");
      expect([...storage.objects.keys()].some((k) => k.includes(img))).toBe(false);
      expect([...storage.objects.keys()].some((k) => k.includes(stale))).toBe(false);
      expect([...storage.objects.keys()].some((k) => k.includes(fresh))).toBe(true);
      const rows = await withTenant(B.schoolId, (db) => db.messageImage.findMany({ where: { id: { in: [img, stale, fresh] } }, select: { id: true } }));
      expect(rows.map((r) => r.id)).toEqual([fresh]);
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

  describe("Sprint 3 secretary, deputies, counsellor", () => {
    it("secretary starts, parent replies, secretary is alerted and replies; counsellor thread is own-only", async () => {
      const secretary = await userWithRoles(A.schoolId, ["secretary"]);
      const counsellor = await userWithRoles(A.schoolId, ["guidance_counsellor"]);
      const t = await staff.officeStart(ctx(A.schoolId, secretary), { guardianId: A.guardianId, studentId: null, subject: "Fees office", body: "Please visit the office." }, reqCtx);
      dispatch.calls = [];
      await portal.reply(g(A), t.id, { body: "On my way.", imageIds: [] }, reqCtx);
      expect(dispatch.calls.map((c) => (c.principal as { userId: string }).userId)).toContain(secretary);
      const replied = await staff.reply(ctx(A.schoolId, secretary), t.id, { body: "Thank you.", imageIds: [] }, reqCtx);
      expect(replied.messages.at(-1)?.body).toBe("Thank you.");

      const own = await staff.officeStart(ctx(A.schoolId, counsellor), { guardianId: A.guardianId, studentId: null, subject: "Welfare", body: "Checking in." }, reqCtx);
      expect(await sees(A, secretary, own.id)).toBe(false);
      expect(await sees(A, counsellor, own.id)).toBe(true);
      dispatch.calls = [];
      await portal.reply(g(A), own.id, { body: "Thank you.", imageIds: [] }, reqCtx);
      expect(dispatch.calls.map((c) => (c.principal as { userId: string }).userId)).toEqual([counsellor]);
      await staff.reply(ctx(A.schoolId, counsellor), own.id, { body: "Any time.", imageIds: [] }, reqCtx);
    });

    it("vice answers the Principal group, assistant the Head group, and neither sees flagged threads", async () => {
      const vice = await userWithRoles(A.schoolId, ["vice_principal"]);
      const assistant = await userWithRoles(A.schoolId, ["assistant_head_teacher"]);
      const toPrincipal = await write(A, { recipient: "PRINCIPAL" });
      expect(await sees(A, vice, toPrincipal.id)).toBe(true);
      await staff.reply(ctx(A.schoolId, vice), toPrincipal.id, { body: "I will follow up.", imageIds: [] }, reqCtx);
      const toHead = await write(A, { recipient: "HEAD_TEACHER" });
      expect(await sees(A, assistant, toHead.id)).toBe(true);
      await staff.reply(ctx(A.schoolId, assistant), toHead.id, { body: "Noted.", imageIds: [] }, reqCtx);

      const flagged = await write(A, { recipient: "BURSAR" });
      await staff.flag(ctx(A.schoolId, A.bursarId), flagged.id, {}, reqCtx);
      expect(await sees(A, vice, flagged.id)).toBe(false);
      expect(await withTenant(A.schoolId, (db) => flaggedMessagesFor(db, A.schoolId, vice))).toBe(0);
      await expect(staff.clearFlag(ctx(A.schoolId, vice), flagged.id, reqCtx)).rejects.toBeInstanceOf(ForbiddenError);
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      expect(await sees(A, principal, flagged.id)).toBe(true);
    });
  });

  describe("Sprint 3 reported-person exclusion on flagged threads", () => {
    const reportedOf = async (threadId: string, schoolId: string = A.schoolId) =>
      (await withTenant(schoolId, (db) => db.messageThread.findUnique({ where: { id: threadId }, select: { reportedUserId: true } })))?.reportedUserId;
    const flaggedCount = (userId: string) => withTenant(A.schoolId, (db) => flaggedMessagesFor(db, A.schoolId, userId));

    it("a reported Principal (sole staff author) cannot see the thread, its flagged count or clear it; clearing restores access", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      await staff.reply(ctx(A.schoolId, principal), t.id, { body: "I have decided.", imageIds: [] }, reqCtx);
      const principalBefore = await flaggedCount(principal);
      const adminBefore = await flaggedCount(A.adminId);
      await portal.report(g(A), t.id, { note: "Not right." }, reqCtx);
      expect(await reportedOf(t.id)).toBe(principal);
      expect(await sees(A, principal, t.id)).toBe(false);
      await expect(staff.get(ctx(A.schoolId, principal), t.id)).rejects.toBeInstanceOf(NotFoundError);
      expect((await staff.list(ctx(A.schoolId, principal), { box: "FLAGGED" })).items.map((i) => i.id)).not.toContain(t.id);
      expect(await flaggedCount(principal)).toBe(principalBefore);
      expect(await flaggedCount(A.adminId)).toBe(adminBefore + 1);
      await expect(staff.clearFlag(ctx(A.schoolId, principal), t.id, reqCtx)).rejects.toBeInstanceOf(NotFoundError);
      await expect(staff.reply(ctx(A.schoolId, principal), t.id, { body: "More.", imageIds: [] }, reqCtx)).rejects.toBeInstanceOf(NotFoundError);
      // Another overseer still sees and clears it; access then returns.
      expect(await sees(A, A.adminId, t.id)).toBe(true);
      await staff.clearFlag(ctx(A.schoolId, A.adminId), t.id, reqCtx);
      expect(await reportedOf(t.id)).toBeNull();
      expect(await sees(A, principal, t.id)).toBe(true);
    });

    it("a reported deputy loses even participant access; the Head Teacher oversees and clears", async () => {
      const assistant = await userWithRoles(A.schoolId, ["assistant_head_teacher"]);
      const head = await userWithRoles(A.schoolId, ["head_teacher"]);
      const t = await write(A, { recipient: "HEAD_TEACHER" });
      await staff.reply(ctx(A.schoolId, assistant), t.id, { body: "Noted.", imageIds: [] }, reqCtx);
      expect(await sees(A, assistant, t.id)).toBe(true);
      await portal.report(g(A), t.id, {}, reqCtx);
      expect(await reportedOf(t.id)).toBe(assistant);
      expect(await sees(A, assistant, t.id)).toBe(false);
      await expect(staff.get(ctx(A.schoolId, assistant), t.id)).rejects.toBeInstanceOf(NotFoundError);
      expect(await sees(A, head, t.id)).toBe(true);
      await staff.clearFlag(ctx(A.schoolId, head), t.id, reqCtx);
      expect(await sees(A, assistant, t.id)).toBe(true);
    });

    it("a staff flag about the sole author excludes that Principal; the flagger is never the reported person", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      await staff.reply(ctx(A.schoolId, principal), t.id, { body: "As I said.", imageIds: [] }, reqCtx);
      await staff.pass(ctx(A.schoolId, principal), t.id, { recipient: "BURSAR" }, reqCtx);
      await staff.flag(ctx(A.schoolId, A.bursarId), t.id, { note: "Please look." }, reqCtx);
      expect(await reportedOf(t.id)).toBe(principal);
      expect(await sees(A, principal, t.id)).toBe(false);
      expect(await sees(A, A.bursarId, t.id)).toBe(true);
    });

    it("a Principal whose own message matches a safeguarding word is excluded, but the send still returns", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      const sent = await staff.reply(ctx(A.schoolId, principal), t.id, { body: "Your child was bullied today.", imageIds: [] }, reqCtx);
      const matchedId = sent.messages.at(-1)!.id;
      // The send returns the thread with no flag or match shown to them.
      expect(sent.flag).toBeNull();
      expect(sent.safeguardingMessageIds).toEqual([]);
      expect(sent.canClearFlag).toBe(false);
      expect(await reportedOf(t.id)).toBe(principal);
      expect(await sees(A, principal, t.id)).toBe(false);
      await expect(staff.get(ctx(A.schoolId, principal), t.id)).rejects.toBeInstanceOf(NotFoundError);
      const adminSeen = await staff.get(ctx(A.schoolId, A.adminId), t.id);
      expect(adminSeen.safeguardingMessageIds).toEqual([matchedId]);
    });

    it("several staff authors unnamed is ambiguous: nobody is recorded as reported and no exclusion applies", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const vice = await userWithRoles(A.schoolId, ["vice_principal"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      await staff.reply(ctx(A.schoolId, principal), t.id, { body: "One.", imageIds: [] }, reqCtx);
      await staff.reply(ctx(A.schoolId, vice), t.id, { body: "Two.", imageIds: [] }, reqCtx);
      await portal.report(g(A), t.id, {}, reqCtx);
      expect(await reportedOf(t.id)).toBeNull();
      expect(await sees(A, principal, t.id)).toBe(true);
      expect((await staff.get(ctx(A.schoolId, principal), t.id)).flag).toBeNull();
    });

    it("naming the reported person resolves the several-authors ambiguity", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const vice = await userWithRoles(A.schoolId, ["vice_principal"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      await staff.reply(ctx(A.schoolId, principal), t.id, { body: "One.", imageIds: [] }, reqCtx);
      await staff.reply(ctx(A.schoolId, vice), t.id, { body: "Two.", imageIds: [] }, reqCtx);
      // The family is offered the connected people to name.
      const familyView = await portal.get(g(A), t.id);
      expect(familyView.reportablePeople.map((p) => p.userId)).toEqual(expect.arrayContaining([principal, vice]));
      await portal.report(g(A), t.id, { reportedUserId: vice }, reqCtx);
      expect(await reportedOf(t.id)).toBe(vice);
      expect(await sees(A, vice, t.id)).toBe(false);
      expect(await sees(A, principal, t.id)).toBe(true);
      await staff.clearFlag(ctx(A.schoolId, A.adminId), t.id, reqCtx);
    });

    it("a staff flagger may name a connected person, never themself or a stranger", async () => {
      const principal = await userWithRoles(A.schoolId, ["principal"]);
      const vice = await userWithRoles(A.schoolId, ["vice_principal"]);
      const stranger = await userWithRoles(A.schoolId, ["teacher"]);
      const t = await write(A, { recipient: "PRINCIPAL" });
      await staff.reply(ctx(A.schoolId, principal), t.id, { body: "One.", imageIds: [] }, reqCtx);
      await staff.reply(ctx(A.schoolId, vice), t.id, { body: "Two.", imageIds: [] }, reqCtx);
      await staff.pass(ctx(A.schoolId, principal), t.id, { recipient: "BURSAR" }, reqCtx);
      const bursarView = await staff.get(ctx(A.schoolId, A.bursarId), t.id);
      expect(bursarView.reportablePeople.map((p) => p.userId)).not.toContain(A.bursarId);
      await expect(staff.flag(ctx(A.schoolId, A.bursarId), t.id, { reportedUserId: stranger }, reqCtx)).rejects.toBeInstanceOf(ValidationError);
      await expect(staff.flag(ctx(A.schoolId, A.bursarId), t.id, { reportedUserId: A.bursarId }, reqCtx)).rejects.toBeInstanceOf(ValidationError);
      await staff.flag(ctx(A.schoolId, A.bursarId), t.id, { reportedUserId: principal }, reqCtx);
      expect(await reportedOf(t.id)).toBe(principal);
      expect(await sees(A, principal, t.id)).toBe(false);
      expect(await sees(A, vice, t.id)).toBe(true);
      await staff.clearFlag(ctx(A.schoolId, A.adminId), t.id, reqCtx);
    });

    it("a guardian's safeguarding word to the office reports nobody; the admin sees, clears, and still sees the parent's later report", async () => {
      // The e2e shape: the office has one holder here (the secretary from
      // the earlier test), and in a fresh school that holder is the owner.
      // Neither is the subject of "an older pupil beat her on the bus".
      const t = await write(A, { recipient: "OFFICE", subject: "Bus", body: "She says an older pupil beat her on the bus." });
      expect(await reportedOf(t.id)).toBeNull();
      expect((await staff.list(ctx(A.schoolId, A.adminId), { box: "FLAGGED" })).items.map((i) => i.id)).toContain(t.id);
      const seen = await staff.get(ctx(A.schoolId, A.adminId), t.id);
      expect(seen.flag?.reason).toBe("SAFEGUARDING_WORDS");
      expect(seen.safeguardingMessageIds).toEqual([t.messages[0]!.id]);
      await staff.clearFlag(ctx(A.schoolId, A.adminId), t.id, reqCtx);
      // Reporting the office conversation before any reply likewise names
      // no sole holder: a generic inbox is not a reported person.
      await portal.report(g(A), t.id, { note: "Nobody has called me back." }, reqCtx);
      expect(await reportedOf(t.id)).toBeNull();
      const reported = await staff.get(ctx(A.schoolId, A.adminId), t.id);
      expect(reported.flag).toMatchObject({ reason: "REPORTED", note: "Nobody has called me back." });
    });

    it("in a fresh school, a safeguarding word to the sole Principal reports nobody, but a parent report of that conversation does", async () => {
      const C = await setUp("c");
      const principal = await userWithRoles(C.schoolId, ["principal"]);
      const flagged = await write(C, { recipient: "PRINCIPAL", body: "Someone touched her in the bus" });
      expect(await reportedOf(flagged.id, C.schoolId)).toBeNull();
      expect(await sees(C, principal, flagged.id)).toBe(true);
      expect((await staff.get(ctx(C.schoolId, principal), flagged.id)).safeguardingMessageIds).toEqual([flagged.messages[0]!.id]);
      expect((await staff.list(ctx(C.schoolId, C.ownerId), { box: "FLAGGED" })).items.map((i) => i.id)).toContain(flagged.id);

      const reportedThread = await write(C, { recipient: "PRINCIPAL" });
      await portal.report(g(C), reportedThread.id, {}, reqCtx);
      expect(await reportedOf(reportedThread.id, C.schoolId)).toBe(principal);
      expect(await sees(C, principal, reportedThread.id)).toBe(false);
      expect(await sees(C, C.ownerId, reportedThread.id)).toBe(true);
    });

    it("the sole overseer is never excluded: a report about the only owner's own reply stays visible and clearable by them", async () => {
      const D = await setUp("d");
      // A small school: the owner is the whole office and, once the admin
      // is inactive, the only overseer there is.
      await withTenant(D.schoolId, (db) => db.user.update({ where: { id: D.adminId }, data: { isActive: false } }));
      const t = await write(D, { recipient: "OFFICE", body: "She says an older pupil beat her on the bus." });
      expect(await reportedOf(t.id, D.schoolId)).toBeNull();
      expect((await staff.list(ctx(D.schoolId, D.ownerId), { box: "FLAGGED" })).items.map((i) => i.id)).toContain(t.id);
      await staff.clearFlag(ctx(D.schoolId, D.ownerId), t.id, reqCtx);
      await staff.reply(ctx(D.schoolId, D.ownerId), t.id, { body: "We are looking into it.", imageIds: [] }, reqCtx);
      await portal.report(g(D), t.id, { note: "Not good enough." }, reqCtx);
      // Sole staff author, but excluding them would orphan the flag.
      expect(await reportedOf(t.id, D.schoolId)).toBeNull();
      expect(await sees(D, D.ownerId, t.id)).toBe(true);
      expect((await staff.get(ctx(D.schoolId, D.ownerId), t.id)).flag?.reason).toBe("REPORTED");
      await staff.clearFlag(ctx(D.schoolId, D.ownerId), t.id, reqCtx);
    });
  });

});
