import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { ConfigService } from "@nestjs/config";
import { Logger } from "@nestjs/common";
import { basePrisma, withTenant } from "@school-kit/db";
import { reminderResultText, sendRemindersSchema, type ReminderCampaignProposalDto } from "@school-kit/types";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthContext } from "../../common/auth/auth-context";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service";
import type { DeliveryChannel, NotificationRequest } from "../notifications/notification-dispatch.service";
import { deleteSchoolRows } from "../platform-admin/school-deletion";
import { ReminderCampaignRunnerService } from "./reminder-campaign-runner.service";
import { ReminderCampaignsService, SEND_LEASE_MS } from "./reminder-campaigns.service";
import { ReminderSendPort, type ReminderSmsProducer, type SendOutcome } from "./reminder-send.port";

// Real PostgreSQL, as app_user under RLS, with fake providers: no real family
// is ever contacted (docs/modules/reminder-campaigns.md).

class FakePort extends ReminderSendPort {
  channels = { email: true, sms: true, push: false };
  emailReady = true;
  smsReady = true;
  emails: { to: string; html: string; idempotencyKey: string; purpose?: string }[] = [];
  texts: { to: string; text: string; eventType?: string }[] = [];
  smsProducersChecked: (ReminderSmsProducer | undefined)[] = [];
  pushes: NotificationRequest[] = [];
  emailOutcome: () => SendOutcome = () => ({ status: "ACCEPTED", providerRef: `em_${this.emails.length}` });
  smsOutcome: () => SendOutcome = () => ({ status: "ACCEPTED", providerRef: `sm_${this.texts.length}` });
  pushAnswer: (req: NotificationRequest) => DeliveryChannel = (req) => (req.smsAvailable ? "SMS" : "NONE");
  emailConfigured() { return this.emailReady; }
  smsConfigured(_schoolId: string, producer?: ReminderSmsProducer) { this.smsProducersChecked.push(producer); return this.smsReady; }
  override async smsPricePerSegmentKobo(): Promise<bigint | null> { return 12n; }
  async enabledChannels() { return { ...this.channels }; }
  async sendEmail(p: { to: string; html: string; idempotencyKey: string; purpose?: string }) { this.emails.push(p); return this.emailOutcome(); }
  async sendSms(to: string, text: string, _sender?: string, attribution?: { eventType: string }) { this.texts.push({ to, text, eventType: attribution?.eventType }); return this.smsOutcome(); }
  async pushOrSms(req: NotificationRequest) {
    const a = this.pushAnswer(req);
    if (a === "PUSH") this.pushes.push(req);
    return a;
  }
}

const DAY = () => new Date("2026-11-09T10:00:00.000Z"); // 11:00 Lagos
const NIGHT = () => new Date("2026-11-09T21:30:00.000Z"); // 22:30 Lagos
const schoolIds: string[] = [];
const features = new FeatureSwitchesService(new ConfigService({}));
let port: FakePort;
let service: ReminderCampaignsService;

async function makeSchool(name: string) {
  const school = await basePrisma.school.create({
    data: { name, slug: `rc-${randomUUID()}`, status: "ACTIVE", featureSwitches: { "reminder-campaigns": true } },
  });
  schoolIds.push(school.id);
  return withTenant(school.id, async (db) => {
    const mkUser = async (key: string, permissions: string[]) => {
      const user = await db.user.create({ data: { schoolId: school.id, firstName: "Staff", lastName: key } });
      const role = await db.role.upsert({
        where: { schoolId_key: { schoolId: school.id, key } },
        create: { schoolId: school.id, key, name: key, permissions },
        update: {},
      });
      await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return { auth: { schoolId: school.id, userId: user.id, sessionId: "t" } as AuthContext, roleId: role.id };
    };
    const bursar = await mkUser("bursar", ["finance.debtors.read", "finance.debtors.remind"]);
    const other = await mkUser("clerk", []);
    const year = await db.academicYear.create({ data: { schoolId: school.id, label: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-31") } });
    const term = await db.term.create({ data: { schoolId: school.id, academicYearId: year.id, name: "First Term", sequence: 1, isCurrent: true, startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15") } });
    const level = await db.classLevel.create({ data: { schoolId: school.id, name: "JSS 1", code: "jss1", orderIndex: 1, stage: "JSS" } });
    const arm = await db.classArm.create({ data: { schoolId: school.id, classLevelId: level.id, name: "JSS 1A", code: "a" } });
    await db.notificationPreference.create({ data: { schoolId: school.id, emailEnabled: true, smsEnabled: true, pushEnabled: false, updatedBy: bursar.auth.userId } });

    const invoice = (studentId: string, totalDue: number, extra: { sequence?: number; status?: "ISSUED" | "OVERDUE"; totalPaid?: number } = {}) =>
      db.invoice.create({
        data: {
          schoolId: school.id, studentId, termId: term.id, academicYearId: year.id, classArmId: arm.id, status: extra.status ?? "ISSUED",
          sequence: extra.sequence ?? 1, items: [], totalAmount: totalDue, totalDiscount: 0, totalDue, totalPaid: extra.totalPaid ?? 0,
          dueDate: new Date("2026-10-01"), issuedAt: new Date(), issuedBy: bursar.auth.userId,
        },
      });
    const student = async (first: string, n: string) => {
      const s = await db.student.create({ data: { schoolId: school.id, firstName: first, lastName: "Debtor", admissionNumber: n, dateOfBirth: new Date("2014-01-01"), gender: "FEMALE" } });
      await db.enrollment.create({ data: { schoolId: school.id, studentId: s.id, termId: term.id, academicYearId: year.id, classArmId: arm.id, status: "ENROLLED" } });
      return s;
    };
    const guardian = async (first: string, email: string | null, phone: string) =>
      db.guardian.create({ data: { schoolId: school.id, firstName: first, lastName: "Parent", relationship: "MOTHER", email, phone } });
    const link = (studentId: string, guardianId: string, isPrimary = false) =>
      db.studentGuardian.create({ data: { schoolId: school.id, studentId, guardianId, isPrimary } });

    // Ada: two invoices (term + supplementary), two guardians (both emails, one phone).
    const ada = await student("Ada", "A1");
    const adaInv = await invoice(ada.id, 50_000_00);
    await invoice(ada.id, 5_000_00, { sequence: 2, status: "OVERDUE" });
    const mum = await guardian("Mum", "mum@example.test", "08031234567");
    const dad = await guardian("Dad", "dad@example.test", "08039999999");
    await link(ada.id, mum.id, true);
    await link(ada.id, dad.id);
    // Bo: Ada's sibling, shares Mum.
    const bo = await student("Bo", "A2");
    const boInv = await invoice(bo.id, 20_000_00);
    await link(bo.id, mum.id, true);
    // Paid: nothing owed.
    const paid = await student("Paid", "A3");
    await invoice(paid.id, 10_000_00, { totalPaid: 10_000_00 });
    await link(paid.id, mum.id);
    // Plan: on a payment plan.
    const plan = await student("Plan", "A4");
    const planInv = await invoice(plan.id, 10_000_00);
    await db.paymentPlan.create({ data: { schoolId: school.id, invoiceId: planInv.id, name: "Two parts", createdBy: bursar.auth.userId } });
    await link(plan.id, mum.id);
    // Orphan: owes, no guardian.
    const orphan = await student("Orphan", "A5");
    await invoice(orphan.id, 10_000_00);

    return { schoolId: school.id, bursar, other, termId: term.id, ada, adaInv, bo, boInv, paid, plan, orphan, mum, dad };
  }, { timeoutMs: 30_000 });
}

describe("fee reminder campaigns against PostgreSQL", () => {
  let A: Awaited<ReturnType<typeof makeSchool>>;
  let B: Awaited<ReturnType<typeof makeSchool>>;

  beforeEach(async () => {
    port = new FakePort();
    service = new ReminderCampaignsService(features, port);
    service.autoRun = false;
    A = await makeSchool("Reminders A");
    B = await makeSchool("Reminders B");
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    for (const id of schoolIds) {
      await basePrisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_school_id', ${id}, true)`;
        await deleteSchoolRows(tx, id);
      }, { timeout: 60_000 });
    }
    await basePrisma.$disconnect();
  });

  const prepare = (ids: string[], opts: { includePaymentPlans?: boolean; overdueOnly?: boolean; scheduledFor?: string; includeInvoiceLink?: boolean; useWhatsApp?: boolean } = {}, who = A.bursar.auth, termId = A.termId) =>
    service.prepare(who, { clientRequestId: randomUUID(), termId, studentIds: ids, options: { includePaymentPlans: false, overdueOnly: false, ...opts } }, null);
  const confirm = (p: ReminderCampaignProposalDto, who = A.bursar.auth) => service.confirm(who, p.id, p.previewHash, null);
  const run = (id: string, now = DAY) => service.processCampaign(A.schoolId, id, { now });
  const all = () => [A.ada.id, A.bo.id, A.paid.id, A.plan.id, A.orphan.id];
  const sendsOf = (id: string) => withTenant(A.schoolId, (db) => db.reminderCampaignSend.findMany({ where: { campaignId: id }, orderBy: [{ studentId: "asc" }, { channel: "asc" }] }));

  // ---------------------------------------------------------------------
  it("sends independently reviewed email when the selected WhatsApp channel has no eligible recipients", async () => {
    const review = await prepare([A.bo.id], { useWhatsApp: true });
    expect(review.canConfirm).toBe(true);
    expect(review.students[0]?.planned).toMatchObject({ emailGuardians: 1, mobile: "NONE" });
    const campaign = await confirm(review);
    await run(campaign.id);
    expect(port.emails).toHaveLength(1);
    expect(port.texts).toHaveLength(0);
    expect(port.pushes).toHaveLength(0);
    expect((await service.getCampaign(A.bursar.auth, campaign.id)).status).toBe("COMPLETED");
  });

  it("previews per student with server figures and exclusions, and sends nothing", async () => {
    const p = await prepare([...all(), B.ada.id]);
    expect(p.canConfirm).toBe(true);
    const by = Object.fromEntries(p.students.map((s) => [s.studentId, s]));
    // Term + supplementary invoices: one student, one balance.
    expect(by[A.ada.id]).toMatchObject({ name: "Ada Debtor", balance: 55_000_00, invoiceCount: 2, overdue: true, eligibility: "ELIGIBLE", classLabel: "JSS 1 · JSS 1A", planned: { emailGuardians: 2, mobile: "SMS_ONLY" } });
    expect(by[A.bo.id]!.eligibility).toBe("ELIGIBLE");
    expect(by[A.paid.id]!.eligibility).toBe("NO_BALANCE");
    expect(by[A.plan.id]!.eligibility).toBe("ON_PAYMENT_PLAN");
    expect(by[A.orphan.id]!.eligibility).toBe("NO_GUARDIAN");
    expect(by[B.ada.id]).toMatchObject({ eligibility: "NOT_FOUND", name: null, balance: 0 });
    expect(p.counts).toMatchObject({ selected: 6, eligible: 2, plannedSends: 5, excluded: { NO_BALANCE: 1, ON_PAYMENT_PLAN: 1, NO_GUARDIAN: 1, NOT_FOUND: 1 } });
    expect(p.batchWarnings.map((w) => w.code)).toContain("SHARED_GUARDIANS");
    expect(p.batchWarnings.map((w) => w.code)).toContain("SMS_SENDER_SCHOOLKIT");
    expect(port.emails.length + port.texts.length).toBe(0);
    // Options: include plans; overdue only keeps Ada (has an OVERDUE invoice) and drops Bo.
    const withPlans = await prepare(all(), { includePaymentPlans: true });
    expect(withPlans.students.find((s) => s.studentId === A.plan.id)!.eligibility).toBe("ELIGIBLE");
    const overdue = await prepare(all(), { overdueOnly: true });
    expect(overdue.students.find((s) => s.studentId === A.bo.id)!.eligibility).toBe("NOT_OVERDUE");
  });

  it("shows a configured cost ceiling for all potential campaign SMS segments", async () => {
    const rate = vi.spyOn(port, "smsPricePerSegmentKobo").mockResolvedValue(null);
    const unpriced = await prepare([A.bo.id]);
    expect(unpriced.smsEstimate).toMatchObject({ maximumKobo: null });
    rate.mockResolvedValue(12n);
    const priced = await prepare([A.bo.id]);
    expect(priced.smsEstimate?.segments).toBeGreaterThan(0);
    expect(priced.smsEstimate?.maximumKobo).toBe(String(12 * priced.smsEstimate!.segments));
    await expect(confirm(unpriced)).rejects.toMatchObject({ code: "REMINDER_PREVIEW_STALE" });
  });

  it("scopes by class IDENTITY on the server: two levels both with an arm called \"A\", only the requested one is reminded", async () => {
    const twin = await withTenant(A.schoolId, async (db) => {
      const year = await db.term.findUniqueOrThrow({ where: { id: A.termId }, select: { academicYearId: true } });
      const mk = async (levelName: string, code: string, first: string) => {
        const level = await db.classLevel.create({ data: { schoolId: A.schoolId, name: levelName, code, orderIndex: 5, stage: "JSS" } });
        const arm = await db.classArm.create({ data: { schoolId: A.schoolId, classLevelId: level.id, name: "A", code: `${code}a` } });
        const s = await db.student.create({ data: { schoolId: A.schoolId, firstName: first, lastName: "Twin", admissionNumber: `T-${code}`, dateOfBirth: new Date("2014-01-01"), gender: "MALE" } });
        await db.enrollment.create({ data: { schoolId: A.schoolId, studentId: s.id, termId: A.termId, academicYearId: year.academicYearId, classArmId: arm.id, status: "ENROLLED" } });
        await db.invoice.create({ data: { schoolId: A.schoolId, studentId: s.id, termId: A.termId, academicYearId: year.academicYearId, classArmId: arm.id, status: "OVERDUE", sequence: 1, items: [], totalAmount: 1_000_00, totalDiscount: 0, totalDue: 1_000_00, totalPaid: 0, dueDate: new Date("2026-10-01"), issuedAt: new Date(), issuedBy: A.bursar.auth.userId } });
        await db.studentGuardian.create({ data: { schoolId: A.schoolId, studentId: s.id, guardianId: A.mum.id, isPrimary: true } });
        return { arm, s };
      };
      return { j1: await mk("JSS 7", "j7", "Seven"), j2: await mk("JSS 8", "j8", "Eight") };
    });
    // The browser selected both (a name filter cannot tell two "A" arms apart); the server enforces the ID scope.
    const p = await service.prepare(A.bursar.auth, {
      clientRequestId: randomUUID(), termId: A.termId, studentIds: [twin.j1.s.id, twin.j2.s.id],
      options: { includePaymentPlans: false, overdueOnly: false, classArmIds: [twin.j2.arm.id] },
    }, null);
    const by = Object.fromEntries(p.students.map((x) => [x.studentId, x.eligibility]));
    expect(by).toEqual({ [twin.j1.s.id]: "OUT_OF_SCOPE", [twin.j2.s.id]: "ELIGIBLE" });
    expect(p.counts).toMatchObject({ eligible: 1, excluded: { OUT_OF_SCOPE: 1 } });
    // Confirming recomputes under the same scope: only the JSS 8 child is planned and sent.
    const c = await confirm(p);
    expect(await run(c.id)).toBe("DONE");
    expect([...new Set((await sendsOf(c.id)).map((x) => x.studentId))]).toEqual([twin.j2.s.id]);
    // A scope naming another school's class matches nobody here.
    const forged = await service.prepare(A.bursar.auth, {
      clientRequestId: randomUUID(), termId: A.termId, studentIds: [twin.j2.s.id],
      options: { includePaymentPlans: false, overdueOnly: false, classArmIds: [randomUUID()] },
    }, null);
    expect(forged.students[0]!.eligibility).toBe("OUT_OF_SCOPE");
    expect(forged.canConfirm).toBe(false);
  });

  it("confirms once into a journal, sends each planned slot once, and reports per-send outcomes", async () => {
    const p = await prepare(all());
    const c = await confirm(p);
    expect(c).toMatchObject({ status: "RUNNING", counts: { PENDING: 5 } });
    expect((await confirm(p)).id).toBe(c.id); // a repeat is the same campaign
    expect(await service.getProposal(A.bursar.auth, p.id)).toMatchObject({ status: "CONFIRMED", campaignId: c.id, students: [], dataCleared: true });

    expect(await run(c.id)).toBe("DONE");
    expect(port.emails.map((e) => e.to).sort()).toEqual(["dad@example.test", "mum@example.test", "mum@example.test"]);
    expect(port.texts).toHaveLength(2);
    expect(port.emails[0]!.idempotencyKey).toMatch(/^reminder-send\//);
    const done = await service.getCampaign(A.bursar.auth, c.id, DAY());
    expect(done).toMatchObject({ status: "COMPLETED", counts: { ACCEPTED: 5, PENDING: 0 } });
    expect(done.students.find((s) => s.studentId === A.ada.id)!.sends.map((s) => [s.slot, s.channelUsed, s.outcome])).toEqual([
      ["EMAIL", "EMAIL", "ACCEPTED"], ["EMAIL", "EMAIL", "ACCEPTED"], ["MOBILE", "SMS", "ACCEPTED"],
    ]);
    // Running again sends nothing more.
    expect(await run(c.id)).toBe("DONE");
    expect(port.emails.length + port.texts.length).toBe(5);
    // The journal and audits hold ids and states, never contacts, names or amounts.
    const stored = await withTenant(A.schoolId, async (db) => ({
      sends: await db.reminderCampaignSend.findMany({ where: { campaignId: c.id } }),
      audits: await db.auditLog.findMany({ where: { schoolId: A.schoolId, entityType: "reminder_campaign" } }),
      ai: await db.aIInteractionLog.count({ where: { schoolId: A.schoolId } }),
    }));
    expect(JSON.stringify(stored)).not.toMatch(/@example|0803|Ada|Debtor|55000|5500000/);
    expect(stored.audits.map((a) => a.action).sort()).toEqual(["reminder-campaign.complete", "reminder-campaign.confirm", "reminder-campaign.prepare"]);
    expect(stored.ai).toBe(0);
  });

  it("is tenant- and requester-bound", async () => {
    const p = await prepare(all());
    await expect(service.getProposal(B.bursar.auth, p.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.getProposal(A.other.auth, p.id)).rejects.toMatchObject({ code: "FORBIDDEN" }); // no finance grants
    await withTenant(A.schoolId, (db) => db.role.update({ where: { id: A.other.roleId }, data: { permissions: ["finance.debtors.read", "finance.debtors.remind"] } }));
    await expect(service.getProposal(A.other.auth, p.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(confirm(p, A.other.auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const c = await confirm(p);
    await expect(service.getCampaign(B.bursar.auth, c.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.halt(A.other.auth, c.id, null)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses confirmation after permission removal, deactivation, suspension or the switch going off", async () => {
    const p = await prepare(all());
    await withTenant(A.schoolId, (db) => db.role.update({ where: { id: A.bursar.roleId }, data: { permissions: ["finance.debtors.read"] } }));
    await expect(confirm(p)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await withTenant(A.schoolId, (db) => db.role.update({ where: { id: A.bursar.roleId }, data: { permissions: ["finance.debtors.read", "finance.debtors.remind"] } }));
    await withTenant(A.schoolId, (db) => db.user.update({ where: { id: A.bursar.auth.userId }, data: { isActive: false } }));
    await expect(confirm(p)).rejects.toMatchObject({ code: "USER_INACTIVE" });
    await withTenant(A.schoolId, (db) => db.user.update({ where: { id: A.bursar.auth.userId }, data: { isActive: true } }));
    await basePrisma.school.update({ where: { id: A.schoolId }, data: { suspendedAt: new Date() } });
    await expect(confirm(p)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await basePrisma.school.update({ where: { id: A.schoolId }, data: { suspendedAt: null, featureSwitches: {} } });
    await expect(confirm(p)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await withTenant(A.schoolId, (db) => db.reminderCampaign.count({ where: { schoolId: A.schoolId } }))).toBe(0);
  });

  it("halts a running campaign when the confirmer loses access or is deactivated, or the school is suspended", async () => {
    for (const change of ["perm", "inactive", "suspend"] as const) {
      const c = await confirm(await prepare(all()));
      if (change === "perm") await withTenant(A.schoolId, (db) => db.role.update({ where: { id: A.bursar.roleId }, data: { permissions: ["finance.debtors.read"] } }));
      if (change === "inactive") await withTenant(A.schoolId, (db) => db.user.update({ where: { id: A.bursar.auth.userId }, data: { isActive: false } }));
      if (change === "suspend") await basePrisma.school.update({ where: { id: A.schoolId }, data: { suspendedAt: new Date() } });
      expect(await run(c.id)).toBe("HALTED");
      const [row] = await withTenant(A.schoolId, (db) => db.reminderCampaign.findMany({ where: { id: c.id } }));
      expect(row!.haltReason).toBe(change === "suspend" ? "SCHOOL_UNAVAILABLE" : "CONFIRMER_ACCESS_REVOKED");
      expect(port.emails.length + port.texts.length).toBe(0);
      // Restore for the next round.
      await withTenant(A.schoolId, (db) => db.role.update({ where: { id: A.bursar.roleId }, data: { permissions: ["finance.debtors.read", "finance.debtors.remind"] } }));
      await withTenant(A.schoolId, (db) => db.user.update({ where: { id: A.bursar.auth.userId }, data: { isActive: true } }));
      await basePrisma.school.update({ where: { id: A.schoolId }, data: { suspendedAt: null } });
    }
  });

  it("refuses a stale review: a payment recorded after preparing changes the fingerprint", async () => {
    const p = await prepare(all());
    await withTenant(A.schoolId, (db) => db.invoice.update({ where: { id: A.boInv.id }, data: { totalPaid: 1_000_00, status: "PARTIALLY_PAID" } }));
    await expect(confirm(p)).rejects.toMatchObject({ code: "REMINDER_PREVIEW_STALE" });
    const fresh = await service.refresh(A.bursar.auth, p.id, randomUUID(), null);
    expect(fresh.students.find((s) => s.studentId === A.bo.id)!.balance).toBe(19_000_00);
    await expect(confirm(p)).rejects.toMatchObject({ code: "REMINDER_PREVIEW_EXPIRED" });
    await expect(service.confirm(A.bursar.auth, fresh.id, "0".repeat(64), null)).rejects.toMatchObject({ code: "REMINDER_PREVIEW_MISMATCH" });
    expect((await confirm(fresh)).status).toBe("RUNNING");
  });

  it("rechecks debt before sending: a balance paid or a plan added mid-run is skipped, with the current amount used otherwise", async () => {
    const c = await confirm(await prepare(all()));
    await withTenant(A.schoolId, async (db) => {
      await db.invoice.update({ where: { id: A.boInv.id }, data: { totalPaid: 20_000_00, status: "PAID" } });
      await db.invoice.update({ where: { id: A.adaInv.id }, data: { totalPaid: 10_000_00, status: "PARTIALLY_PAID" } });
    });
    await run(c.id);
    const dto = await service.getCampaign(A.bursar.auth, c.id, DAY());
    expect(dto.students.find((s) => s.studentId === A.bo.id)!.sends.map((s) => [s.outcome, s.reason])).toEqual([["SKIPPED", "NO_BALANCE"], ["SKIPPED", "NO_BALANCE"]]);
    // Ada's message quotes the balance as it is now (₦45,000), not as reviewed.
    expect(port.texts.map((t) => t.text).join()).toContain("45,000");
    const c2 = await confirm(await prepare([A.ada.id]));
    await withTenant(A.schoolId, (db) => db.paymentPlan.create({ data: { schoolId: A.schoolId, invoiceId: A.adaInv.id, name: "Late plan", createdBy: A.bursar.auth.userId } }));
    await run(c2.id);
    const dto2 = await service.getCampaign(A.bursar.auth, c2.id, DAY());
    expect(dto2.counts).toMatchObject({ SKIPPED: 3, ACCEPTED: 0 });
    expect(dto2.students[0]!.sends.every((s) => s.reason === "ON_PAYMENT_PLAN")).toBe(true);
  });

  it("excludes later slots in the same batch when the first send is followed by a full payment", async () => {
    const c = await confirm(await prepare([A.bo.id]));
    vi.spyOn(port, "sendEmail").mockImplementationOnce(async (message) => {
      port.emails.push(message);
      await withTenant(A.schoolId, (db) => db.invoice.update({
        where: { id: A.boInv.id }, data: { totalPaid: 20_000_00, status: "PAID" },
      }));
      return { status: "ACCEPTED", providerRef: "fictional-email" };
    });
    expect(await run(c.id)).toBe("DONE");
    expect(port.emails).toHaveLength(1);
    expect(port.texts).toHaveLength(0);
    expect((await service.getCampaign(A.bursar.auth, c.id, DAY())).students[0]?.sends)
      .toEqual([expect.objectContaining({ outcome: "ACCEPTED" }), expect.objectContaining({ outcome: "SKIPPED", reason: "NO_BALANCE" })]);
  });

  it("attaches a short-lived SchoolKit link only to a single current invoice balance", async () => {
    await basePrisma.school.update({
      where: { id: A.schoolId },
      data: { directBankTransferEnabled: true, bankName: "GTBank", bankAccountName: "Fictional School", bankAccountNumber: "0123456789" },
    });
    await withTenant(A.schoolId, (db) => db.$executeRaw`UPDATE schools SET feature_switches = COALESCE(feature_switches, '{}') || '{"direct-bank-transfer":true}'::jsonb WHERE id = ${A.schoolId}`);
    const withLink = await confirm(await prepare([A.ada.id, A.bo.id], { includeInvoiceLink: true }));
    await run(withLink.id);
    const withUrl = port.emails.filter((email) => email.html.includes("/pay/"));
    expect(withUrl).toHaveLength(1);
    expect(withUrl[0]?.html).toContain("Bo Debtor");
    const url = withUrl[0]?.html.match(/href="([^"]*\/pay\/[^"]+)"/)?.[1] ?? "";
    expect(url).toMatch(/\/pay\//);
    expect(port.texts.every((sms) => !sms.text.includes(url))).toBe(true);
    port.emails.length = 0;
    const stale = await confirm(await prepare([A.bo.id], { includeInvoiceLink: true }));
    await withTenant(A.schoolId, (db) => db.invoice.update({
      where: { id: A.boInv.id }, data: { status: "PARTIALLY_PAID", totalPaid: 5_000_00 },
    }));
    await run(stale.id, () => new Date(DAY().getTime() + 2 * 60_000));
    expect(port.emails).toHaveLength(1);
    expect(port.emails[0]?.html).not.toContain(url);
    expect(port.emails[0]?.html).toContain("/pay/");
    expect(port.emails[0]?.html).toContain("15,000");
  });

  it("quotes and queues WhatsApp only for the verified guardian and a matching single live invoice", async () => {
    vi.spyOn(port, "whatsappRate").mockResolvedValue(35n);
    const queued = vi.spyOn(port, "queueWhatsApp").mockResolvedValue(true);
    await basePrisma.school.update({
      where: { id: A.schoolId }, data: { directBankTransferEnabled: true, bankName: "GTBank", bankAccountName: "Fictional School", bankAccountNumber: "0123456789" },
    });
    await withTenant(A.schoolId, async (db) => {
      await db.notificationPreference.update({ where: { schoolId: A.schoolId }, data: { paidWhatsAppEnabled: true } });
      await db.messagingSchoolMetaConnection.create({
        data: { schoolId: A.schoolId, wabaId: "76421", phoneNumberId: "76422", encryptedToken: "fictional" },
      });
      await db.messagingGuardianConsent.create({
        data: { schoolId: A.schoolId, guardianId: A.mum.id, phone: "2348031234567",
          consentVersion: "whatsapp-transactional-v1", verifiedAt: DAY() },
      });
      await db.$executeRaw`UPDATE schools SET feature_switches = COALESCE(feature_switches, '{}') || '{"direct-bank-transfer":true}'::jsonb WHERE id = ${A.schoolId}`;
    });
    const prepared = await prepare([A.ada.id, A.bo.id], { useWhatsApp: true });
    expect(prepared.whatsappEstimate).toEqual({ recipients: 1, maximumKobo: "35" });
    expect(prepared.students.find((student) => student.studentId === A.ada.id)?.planned.mobile).toBe("NONE");
    const campaign = await confirm(prepared);
    await run(campaign.id);
    expect(port.texts).toHaveLength(0);
    expect(queued).toHaveBeenCalledTimes(1);
    expect(queued).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: A.boInv.id, guardianId: A.mum.id }));
  });

  it("requires a fresh approval before an SMS unit price increases", async () => {
    const campaign = await confirm(await prepare([A.bo.id]));
    const price = vi.spyOn(port, "smsPricePerSegmentKobo").mockResolvedValue(13n);
    await run(campaign.id);
    expect(port.texts).toHaveLength(0);
    expect(port.emails).toHaveLength(1);
    expect(await service.getCampaign(A.bursar.auth, campaign.id, DAY()))
      .toMatchObject({ status: "HALTED", haltReason: "PRICE_APPROVAL_REQUIRED" });
    await expect(service.resume(A.bursar.auth, campaign.id, null)).rejects.toMatchObject({ code: "CAMPAIGN_REAPPROVAL_REQUIRED" });
    const firstReview = await service.getReapprovalQuote(A.bursar.auth, campaign.id);
    expect(firstReview).toMatchObject({ remainingMobileSlots: 1, smsUnitKobo: "13" });
    price.mockResolvedValue(14n);
    await expect(service.reapprove(A.bursar.auth, campaign.id, firstReview.previewHash, null)).rejects.toMatchObject({ httpStatus: 409 });
    const approved = await service.getReapprovalQuote(A.bursar.auth, campaign.id);
    await service.reapprove(A.bursar.auth, campaign.id, approved.previewHash, null);
    await run(campaign.id);
    expect(port.texts).toHaveLength(1);
    expect(port.emails).toHaveLength(1);
  });

  it("allows configured repeat intervals while keeping channels in the same campaign together", async () => {
    vi.spyOn(port, "frequencyMinutes").mockReturnValue(90);
    const first = await confirm(await prepare([A.bo.id]));
    const second = await confirm(await prepare([A.bo.id]));
    await run(first.id);
    expect(port.emails).toHaveLength(1);
    expect(port.texts).toHaveLength(1);
    await run(second.id);
    expect(port.emails).toHaveLength(1);
    expect(port.texts).toHaveLength(1);
    const skipped = await service.getCampaign(A.bursar.auth, second.id, DAY());
    expect(skipped.counts.SKIPPED).toBe(2);
    expect(skipped.students.flatMap((student) => student.sends).every((send) => send.reason === "FREQUENCY_LIMIT")).toBe(true);
  });

  it("holds a durable schedule until the scheduled date and rechecks eligibility when due", async () => {
    const due = new Date();
    due.setUTCDate(due.getUTCDate() + 1);
    due.setUTCHours(10, 0, 0, 0);
    const c = await confirm(await prepare([A.bo.id], { scheduledFor: due.toISOString() }));
    expect(c.scheduledFor).toBe(due.toISOString());
    expect(await run(c.id, () => new Date(due.getTime() - 60_000))).toBe("HELD");
    expect(port.emails).toHaveLength(0);
    const runner = new ReminderCampaignRunnerService(service);
    const process = service.processCampaign.bind(service);
    const attempted = vi.spyOn(service, "processCampaign").mockImplementation((schoolId, campaignId, options) =>
      campaignId === c.id ? process(schoolId, campaignId, options) : Promise.resolve("DONE"));
    await runner.runOnce({ now: () => new Date(due.getTime() - 60_000) });
    expect(attempted).not.toHaveBeenCalledWith(A.schoolId, c.id, expect.anything());
    await withTenant(A.schoolId, (db) => db.invoice.update({
      where: { id: A.boInv.id }, data: { status: "PAID", totalPaid: 20_000_00 },
    }));
    await runner.runOnce({ now: () => due });
    expect(attempted).toHaveBeenCalledWith(A.schoolId, c.id, expect.anything());
    expect(port.emails).toHaveLength(0);
    expect((await service.getCampaign(A.bursar.auth, c.id, due)).counts.SKIPPED).toBe(2);
    const stale = await prepare([A.ada.id], { scheduledFor: new Date(Date.now() - 60_000).toISOString() });
    expect(stale.batchErrors.map((error) => error.code)).toContain("SCHEDULE_ELAPSED");
    expect(stale.canConfirm).toBe(false);
  });

  it("two confirmations at once make one campaign; two workers at once send each slot once", async () => {
    const p = await prepare(all());
    const [x, y] = await Promise.all([confirm(p), confirm(p)]);
    expect(x.id).toBe(y.id);
    expect(await withTenant(A.schoolId, (db) => db.reminderCampaign.count({ where: { schoolId: A.schoolId } }))).toBe(1);
    await Promise.all([
      service.processCampaign(A.schoolId, x.id, { now: DAY, batchStudents: 1 }),
      service.processCampaign(A.schoolId, x.id, { now: DAY, batchStudents: 1 }),
      service.processCampaign(A.schoolId, x.id, { now: DAY, batchStudents: 1 }),
    ]);
    await run(x.id);
    expect(port.emails).toHaveLength(3);
    expect(port.texts).toHaveLength(2);
    expect((await service.getCampaign(A.bursar.auth, x.id, DAY())).counts.ACCEPTED).toBe(5);
  });

  it("a crash after sending but before recording leaves the send UNKNOWN after the lease, and it is never sent again", async () => {
    const c = await confirm(await prepare([A.bo.id]));
    const err = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const finish = vi.spyOn(ReminderCampaignsService.prototype as unknown as { finish: () => Promise<void> }, "finish");
    finish.mockRejectedValueOnce(new Error("process killed"));
    await expect(run(c.id)).rejects.toThrow("process killed");
    finish.mockRestore();
    err.mockRestore();
    // Bo's two slots were claimed together; the process died after the first
    // provider call. Both claims stand (one sent, one not: the journal cannot
    // tell which), so both will be UNKNOWN: conservative, never repeated.
    expect(port.emails.length + port.texts.length).toBe(1);
    // Within the lease the claims stand: nothing is re-sent; the campaign waits.
    expect(await run(c.id)).toBe("BUSY");
    expect((await sendsOf(c.id)).map((s) => s.status)).toEqual(["SENDING", "SENDING"]);
    // After the lease: UNKNOWN, never retried, and the campaign can finish.
    const later = () => new Date(DAY().getTime() + SEND_LEASE_MS + 60_000);
    expect(await run(c.id, later)).toBe("DONE");
    expect((await sendsOf(c.id)).map((s) => [s.status, s.reason])).toEqual([["UNKNOWN", "INTERRUPTED"], ["UNKNOWN", "INTERRUPTED"]]);
    await run(c.id, later);
    expect(port.emails.length + port.texts.length).toBe(1);
    expect((await service.getCampaign(A.bursar.auth, c.id, DAY())).status).toBe("COMPLETED");
  });

  it("a crash before claiming loses nothing: the next run sends each slot once", async () => {
    const c = await confirm(await prepare([A.ada.id]));
    const claim = vi.spyOn(ReminderCampaignsService.prototype as unknown as { claimBatch: () => Promise<never> }, "claimBatch");
    claim.mockRejectedValueOnce(new Error("process killed"));
    await expect(run(c.id)).rejects.toThrow("process killed");
    claim.mockRestore();
    expect(port.emails.length + port.texts.length).toBe(0);
    expect(await run(c.id)).toBe("DONE");
    expect(port.emails).toHaveLength(2);
    expect(port.texts).toHaveLength(1);
  });

  it("a lost provider answer is UNKNOWN and is not retried even on explicit resume; a refusal is FAILED", async () => {
    port.emailOutcome = () => ({ status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" });
    port.smsOutcome = () => ({ status: "REJECTED", reason: "PROVIDER_REFUSED" });
    const c = await confirm(await prepare([A.ada.id]));
    await run(c.id);
    const dto = await service.getCampaign(A.bursar.auth, c.id, DAY());
    expect(dto.counts).toMatchObject({ UNKNOWN: 2, FAILED: 1 });
    expect(dto.status).toBe("COMPLETED");
    await expect(service.resume(A.bursar.auth, c.id, null)).rejects.toMatchObject({ code: "REMINDER_CAMPAIGN_NOT_HALTED" });
    await run(c.id);
    expect(port.emails).toHaveLength(2);
    expect(port.texts).toHaveLength(1);
  });

  it("honours channel changes, push-before-SMS, and halts when no channel is left", async () => {
    const c = await confirm(await prepare([A.ada.id, A.bo.id]));
    port.channels = { email: false, sms: true, push: true };
    port.pushAnswer = (req) => (req.guardianId === A.mum.id ? "PUSH" : "SMS");
    await run(c.id);
    const dto = await service.getCampaign(A.bursar.auth, c.id, DAY());
    for (const s of dto.students) {
      for (const send of s.sends) {
        if (send.slot === "EMAIL") expect([send.outcome, send.reason]).toEqual(["SKIPPED", "CHANNEL_OFF"]);
        else expect([send.channelUsed, send.outcome, send.reason]).toEqual(["PUSH", "ACCEPTED", "QUEUED_FOR_APP"]);
      }
    }
    expect(port.pushes).toHaveLength(2);
    expect(port.texts).toHaveLength(0);
    port.channels = { email: true, sms: true, push: false };
    const c2 = await confirm(await prepare([A.bo.id]));
    port.channels = { email: false, sms: false, push: false };
    expect(await run(c2.id)).toBe("HALTED");
    expect((await service.getCampaign(A.bursar.auth, c2.id, DAY())).haltReason).toBe("NO_CHANNEL");
  });

  it("holds sends during quiet hours and sends them after 06:00", async () => {
    const c = await confirm(await prepare([A.bo.id]));
    expect(await run(c.id, NIGHT)).toBe("HELD");
    expect(port.emails.length + port.texts.length).toBe(0);
    expect((await service.getCampaign(A.bursar.auth, c.id, NIGHT())).heldForQuietHours).toBe(true);
    expect(await run(c.id, DAY)).toBe("DONE");
    expect(port.emails.length + port.texts.length).toBe(2);
  });

  it("the switch is a kill switch: outcomes stay, nothing new is sent, and resuming needs it back on", async () => {
    const c = await confirm(await prepare(all()));
    await service.processCampaign(A.schoolId, c.id, { now: DAY, batchStudents: 1, maxBatches: 1 });
    const sent = port.emails.length + port.texts.length;
    expect(sent).toBeGreaterThan(0);
    await basePrisma.school.update({ where: { id: A.schoolId }, data: { featureSwitches: {} } });
    expect(await run(c.id)).toBe("HALTED");
    expect(port.emails.length + port.texts.length).toBe(sent);
    const halted = await service.getCampaign(A.bursar.auth, c.id, DAY());
    expect(halted).toMatchObject({ status: "HALTED", haltReason: "FEATURE_OFF" });
    expect(halted.counts.ACCEPTED).toBe(sent);
    expect(halted.counts.NOT_REQUESTED).toBe(5 - sent);
    await expect(service.resume(A.bursar.auth, c.id, null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await run(c.id)).toBe("HALTED"); // a halted campaign never restarts by itself
    await basePrisma.school.update({ where: { id: A.schoolId }, data: { featureSwitches: { "reminder-campaigns": true } } });
    expect((await service.resume(A.bursar.auth, c.id, null)).status).toBe("RUNNING");
    await run(c.id);
    expect(port.emails.length + port.texts.length).toBe(5);
  });

  it("the requester can halt; resuming sends only what was never attempted", async () => {
    const c = await confirm(await prepare(all()));
    await service.processCampaign(A.schoolId, c.id, { now: DAY, batchStudents: 1, maxBatches: 1 });
    const first = port.emails.length + port.texts.length;
    const halted = await service.halt(A.bursar.auth, c.id, null);
    expect(halted).toMatchObject({ status: "HALTED", haltReason: "HALTED_BY_REQUESTER" });
    expect((await service.halt(A.bursar.auth, c.id, null)).status).toBe("HALTED"); // idempotent
    expect(await run(c.id)).toBe("HALTED");
    expect(port.emails.length + port.texts.length).toBe(first);
    await service.resume(A.bursar.auth, c.id, null);
    await run(c.id);
    expect(port.emails.length + port.texts.length).toBe(5);
    const audits = await withTenant(A.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: A.schoolId, entityId: c.id } }));
    expect(audits.map((a) => a.action)).toEqual(expect.arrayContaining(["reminder-campaign.halt", "reminder-campaign.resume"]));
  });

  it("prepare is idempotent on clientRequestId; the scheduled runner continues running campaigns", async () => {
    const clientRequestId = randomUUID();
    const body = { clientRequestId, termId: A.termId, studentIds: all(), options: { includePaymentPlans: false, overdueOnly: false } };
    const [a, b] = await Promise.all([service.prepare(A.bursar.auth, body, null), service.prepare(A.bursar.auth, body, null)]);
    expect(a.id).toBe(b.id);
    await expect(service.prepare(A.bursar.auth, { ...body, studentIds: [A.ada.id] }, null)).rejects.toMatchObject({ code: "REMINDER_REQUEST_ID_REUSED" });
    const c = await confirm(a);
    const runner = new ReminderCampaignRunnerService(service);
    expect(await runner.runOnce({ now: DAY })).toBeGreaterThanOrEqual(1);
    expect((await service.getCampaign(A.bursar.auth, c.id, DAY())).status).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------------
  // Legacy POST /finance/debtors/remind, queued through the journal
  // (2026-12-18). The switch gates the reviewed flow only.
  describe("legacy queue (POST /finance/debtors/remind)", () => {
    const queue = (ids: string[], who = A.bursar.auth, termId = A.termId) =>
      service.queueLegacyReminders(who, { termId, studentIds: ids }, null);
    const switchOff = () => basePrisma.school.update({ where: { id: A.schoolId }, data: { featureSwitches: {} } });

    it("queues with the switch off, sends nothing inline, and the worker delivers each slot once", async () => {
      await switchOff();
      // Ada (term + supplementary, two guardians), Plan (payment plans are
      // included, as the endpoint always behaved), Paid, Orphan, a repeat of
      // Ada, and another school's student.
      const result = await queue([A.ada.id, A.plan.id, A.paid.id, A.orphan.id, A.ada.id, B.ada.id]);
      expect(result).toMatchObject({ queued: 2, campaignId: expect.any(String), skipped: 4, noChannel: false });
      expect(result.skippedBy).toEqual({
        NO_BALANCE: 1, NO_GUARDIAN: 1, NO_CONTACT: 0, NOT_FOUND: 1, ALREADY_QUEUED: 1, NO_CHANNEL: 0,
      });
      expect(result.queuedSends).toBeGreaterThanOrEqual(2);
      expect(reminderResultText(result)).toMatch(/^Reminders queued for 2 students\. Not queued:/);
      // Nothing was sent inside the request.
      expect(port.emails.length + port.texts.length).toBe(0);
      const campaign = await service.getCampaign(A.bursar.auth, result.campaignId!);
      expect(campaign).toMatchObject({ origin: "LEGACY_REMIND", proposalId: null, status: "RUNNING" });
      expect(campaign.counts.PENDING).toBe(result.queuedSends);

      await run(result.campaignId!);
      const done = await service.getCampaign(A.bursar.auth, result.campaignId!);
      expect(done.status).toBe("COMPLETED");
      expect(done.counts.ACCEPTED).toBe(result.queuedSends);
      // SMS stayed under the producer the legacy endpoint always used.
      expect(port.texts.every((t) => t.eventType === "FEE_REMINDER")).toBe(true);
      expect(port.smsProducersChecked).toContain("FEE_REMINDER");
      expect(port.emails.every((e) => e.purpose === "fee-reminder-legacy")).toBe(true);
      const audits = await withTenant(A.schoolId, (db) => db.auditLog.findMany({ where: { schoolId: A.schoolId, entityId: result.campaignId! } }));
      expect(audits.map((a) => a.action)).toContain("reminder-campaign.queue-legacy");
    });

    it("a second click inside the dedupe window queues nothing again, even concurrently or from another person", async () => {
      await switchOff();
      const [first, second] = await Promise.all([queue([A.ada.id, A.bo.id]), queue([A.ada.id, A.bo.id])]);
      expect(first.queued + second.queued).toBe(2);
      expect(first.skippedBy.ALREADY_QUEUED + second.skippedBy.ALREADY_QUEUED).toBe(2);
      const campaignId = (first.campaignId ?? second.campaignId)!;
      await run(campaignId);
      const sent = port.emails.length + port.texts.length;
      expect(sent).toBeGreaterThan(0);
      // After delivery, still inside the window: no re-queue, no re-send.
      const again = await queue([A.ada.id, A.bo.id]);
      expect(again).toMatchObject({ queued: 0, campaignId: null });
      expect(again.skippedBy.ALREADY_QUEUED).toBe(2);
      expect(port.emails.length + port.texts.length).toBe(sent);
    });

    it("an UNKNOWN legacy send is never auto-retried and blocks re-queue inside the window", async () => {
      await switchOff();
      port.channels = { email: true, sms: false, push: false };
      port.emailOutcome = () => ({ status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" });
      const result = await queue([A.bo.id]);
      expect(result.queued).toBe(1);
      await run(result.campaignId!);
      const done = await service.getCampaign(A.bursar.auth, result.campaignId!);
      expect(done.counts.UNKNOWN).toBe(1);
      // The runner and a second click both leave it alone.
      expect(await new ReminderCampaignRunnerService(service).runOnce({ now: DAY })).toBeGreaterThanOrEqual(0);
      const again = await queue([A.bo.id]);
      expect(again.queued).toBe(0);
      expect(again.skippedBy.ALREADY_QUEUED).toBe(1);
      expect(port.emails).toHaveLength(1);
    });

    it("a FAILED legacy send does not block a fresh queue", async () => {
      await switchOff();
      port.channels = { email: true, sms: false, push: false };
      port.emailOutcome = () => ({ status: "REJECTED", reason: "PROVIDER_REFUSED" });
      const first = await queue([A.bo.id]);
      await run(first.campaignId!);
      expect((await service.getCampaign(A.bursar.auth, first.campaignId!)).counts.FAILED).toBe(1);
      port.emailOutcome = () => ({ status: "ACCEPTED", providerRef: "em_retry" });
      const second = await queue([A.bo.id]);
      expect(second.queued).toBe(1);
      await run(second.campaignId!);
      expect(port.emails).toHaveLength(2);
    });

    it("no channel queues nothing and says so per student, without blaming contacts", async () => {
      await switchOff();
      port.channels = { email: false, sms: false, push: false };
      const result = await queue([A.ada.id, A.paid.id]);
      expect(result).toMatchObject({ queued: 0, queuedSends: 0, campaignId: null, noChannel: true, skipped: 2 });
      expect(result.skippedBy.NO_CHANNEL).toBe(1);
      expect(result.skippedBy.NO_BALANCE).toBe(1);
      expect(reminderResultText(result)).toMatch(/Settings → Notifications/);
      const campaigns = await withTenant(A.schoolId, (db) => db.reminderCampaign.count({ where: { schoolId: A.schoolId } }));
      expect(campaigns).toBe(0);
    });

    it("an unknown term is a 404, not a page of NO_BALANCE skips", async () => {
      await expect(queue([A.ada.id], A.bursar.auth, randomUUID())).rejects.toMatchObject({ httpStatus: 404 });
      await expect(queue([A.ada.id], A.bursar.auth, B.termId)).rejects.toMatchObject({ httpStatus: 404 });
    });

    it("needs remind alone, not read, and the requester can read and resume their legacy campaign with the switch off", async () => {
      await switchOff();
      const remindOnly = await withTenant(A.schoolId, async (db) => {
        const user = await db.user.create({ data: { schoolId: A.schoolId, firstName: "Remind", lastName: "Only" } });
        const role = await db.role.create({ data: { schoolId: A.schoolId, key: `remind-only-${randomUUID()}`, name: "Remind only", permissions: ["finance.debtors.remind"] } });
        await db.userRole.create({ data: { userId: user.id, roleId: role.id } });
        return { schoolId: A.schoolId, userId: user.id, sessionId: "t" } as AuthContext;
      });
      const result = await queue([A.bo.id], remindOnly);
      expect(result.queued).toBe(1);
      expect((await service.getCampaign(remindOnly, result.campaignId!)).origin).toBe("LEGACY_REMIND");
      await service.halt(remindOnly, result.campaignId!, null);
      expect((await service.resume(remindOnly, result.campaignId!, null)).status).toBe("RUNNING");
      await run(result.campaignId!);
      expect(port.emails.length + port.texts.length).toBeGreaterThan(0);
      // The reviewed flow still refuses this person and this school.
      await expect(prepare([A.bo.id], {}, remindOnly)).rejects.toMatchObject({ httpStatus: 403 });
    });

    it("does not hold legacy sends for quiet hours, and an SMS price rise does not strand them", async () => {
      await switchOff();
      const result = await queue([A.bo.id]);
      vi.spyOn(port, "smsPricePerSegmentKobo").mockResolvedValue(999n);
      expect(await service.processCampaign(A.schoolId, result.campaignId!, { now: NIGHT })).toBe("DONE");
      expect(port.emails.length + port.texts.length).toBe(result.queuedSends);
      expect((await service.getCampaign(A.bursar.auth, result.campaignId!)).status).toBe("COMPLETED");
    });

    it("the scheduled runner recovers a legacy campaign with the switch off and clears the work flag", async () => {
      await switchOff();
      const result = await queue([A.bo.id]);
      const flagged = await basePrisma.school.findUniqueOrThrow({ where: { id: A.schoolId }, select: { reminderWorkPending: true } });
      expect(flagged.reminderWorkPending).toBe(true);
      const runner = new ReminderCampaignRunnerService(service);
      await runner.runOnce({ now: DAY });
      expect((await service.getCampaign(A.bursar.auth, result.campaignId!)).status).toBe("COMPLETED");
      const cleared = await basePrisma.school.findUniqueOrThrow({ where: { id: A.schoolId }, select: { reminderWorkPending: true } });
      expect(cleared.reminderWorkPending).toBe(false);
    });
  });

  it("keeps the legacy request contract (at most 50 ids) and the AI boundary", () => {
    expect(sendRemindersSchema.safeParse({ termId: randomUUID(), studentIds: Array.from({ length: 51 }, () => randomUUID()) }).success).toBe(false);
    expect(sendRemindersSchema.safeParse({ termId: randomUUID(), studentIds: [randomUUID()] }).success).toBe(true);
    for (const f of ["reminder-campaigns.service.ts", "reminder-campaign-preview.ts", "reminder-campaigns.module.ts", "reminder-send.port.ts"]) {
      const imports = readFileSync(join(__dirname, f), "utf8").split("\n").filter((l) => /from "/.test(l)).join("\n");
      expect(imports).not.toMatch(/@school-kit\/ai|AiGenerationService|common\/ai/);
    }
  });
});
