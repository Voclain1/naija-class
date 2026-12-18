import { Injectable } from "@nestjs/common";

import { withTenant, type Prisma, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  MESSAGE_FLAG_LABEL,
  messageRecipientLabel,
  NotFoundError,
  ValidationError,
  type FlagMessageInput,
  type ListMessagesInput,
  type MarkHandledInput,
  type MessageFlagReason,
  type MessageGuardianOptionDto,
  type MessageRecipient,
  type MessageRecipientOptionDto,
  type OfficeStartMessageInput,
  type PassMessageInput,
  type ReplyMessageInput,
  type StaffMessageListDto,
  type StaffMessageThreadDto,
  type StagedMessageImageDto,
  type StaffMessageThreadSummaryDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { StorageService } from "../../common/storage/storage.service.js";
import { MessageAlertsService } from "./message-alerts.service.js";
import { attachMessageImages, checkSafeguarding, flagThread, messageImageLinks, reportablePeople, resolveReportedUserId, stageMessageImage } from "./message-safety.js";
import { childPlacement, holdersOf, messagingIdentity, staffAuthorLabel, visibleTo, type StaffMessagingIdentity } from "./messages.shared.js";

// Phase 9 / CP8.1 — the school's side of messaging (docs/modules/phase-9.md
// §17.8). Each member of staff sees ONLY the conversations addressed or
// passed to them, or that they have written in; nothing else, admins
// included. Within those they reply, pass a conversation to another
// recipient, mark it handled, and close it. The school office (admins and
// Inbox officers) may start a conversation with one parent.
//
// Nothing anyone typed reaches an audit row or a log line: audit rows carry
// ids and recipients only.
//
// CP8.2 (§17.10): images, a member of staff's flag, and safeguarding words.
// A flagged conversation is open to owner/admin/Principal/Head Teacher
// (visibleTo; deputies never), only owner/admins see why it was flagged,
// and overseers alone clear it (messages.oversee). Sprint 3: while flagged,
// a reported leadership user (reported_user_id, when identifiable) cannot
// see the thread, its flagged count or its safeguarding matches, and
// cannot clear the flag — visibleTo/flaggedMessagesFor enforce it.

const MESSAGE_ROLES = ["owner", "admin", "teacher", "bursar", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary", "inbox_officer"] as const;
const OFFICE_START_ROLES = ["owner", "admin", "inbox_officer", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary"] as const;
// Flagged oversight: owner/admin/Principal/Head Teacher only. Deputies
// reply/start as leadership but get no flagged access and do not hold
// messages.oversee (Voclain confirmed deputy scope, 2026-12-18).
const OVERSEE_ROLES = ["owner", "admin", "principal", "head_teacher"] as const;

type Db = PrismaClient;

interface RequestContext {
  ipAddress: string | null;
}

const THREAD_SELECT = {
  id: true,
  subject: true,
  status: true,
  recipient: true,
  recipientUserId: true,
  startedByUserId: true,
  lastMessageAt: true,
  lastMessageBy: true,
  closedAt: true,
  handledByUserId: true,
  flaggedAt: true,
  reportedUserId: true,
  flagReason: true,
  flagNote: true,
  guardian: { select: { id: true, firstName: true, lastName: true, phone: true, relationship: true } },
  student: { select: { id: true, firstName: true, lastName: true } },
  passes: { orderBy: { createdAt: "asc" }, select: { recipient: true, recipientUserId: true, passedByUserId: true, createdAt: true } },
} as const satisfies Prisma.MessageThreadSelect;

type ThreadRow = Prisma.MessageThreadGetPayload<{ select: typeof THREAD_SELECT }>;

@Injectable()
export class MessagesService {
  constructor(
    private readonly alerts: MessageAlertsService,
    private readonly storage: StorageService,
  ) {}

  async list(authCtx: AuthContext, query: ListMessagesInput): Promise<StaffMessageListDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const visible = visibleTo(me, authCtx.schoolId);
      const rows = await db.messageThread.findMany({
        where: { AND: [visible, query.box === "FLAGGED" ? { flaggedAt: { not: null } } : { status: query.box }] },
        orderBy: { lastMessageAt: "desc" },
        take: 200,
        select: { ...THREAD_SELECT, reads: { where: { readerKind: "STAFF", readerId: authCtx.userId }, select: { lastReadAt: true } } },
      });
      const names = await userNames(db, authCtx.schoolId, rows.flatMap((r) => [r.handledByUserId, r.recipientUserId, ...r.passes.map((p) => p.recipientUserId)]));
      const items = rows.map((r) => summary(r, names, isUnread(r, r.reads[0]?.lastReadAt), me));
      const unread = await countUnread(db, authCtx.userId, visible);
      return { items, unread };
    });
  }

  /** One conversation. Opening it marks it read for this member of staff. */
  async get(authCtx: AuthContext, id: string): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const thread = await loadVisible(db, me, authCtx.schoolId, id);
      await markRead(db, authCtx.schoolId, id, authCtx.userId);
      return this.detail(db, authCtx, me, thread);
    });
  }

  /** CP8.2: stages one photo for the next message this person sends. */
  async stageImage(authCtx: AuthContext, buffer: Buffer | undefined): Promise<StagedMessageImageDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    return stageMessageImage(this.storage, authCtx.schoolId, { kind: "STAFF", id: authCtx.userId }, buffer);
  }

  async reply(authCtx: AuthContext, id: string, input: ReplyMessageInput, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    const sent = await withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const thread = await loadVisible(db, me, authCtx.schoolId, id);
      if (thread.status !== "OPEN") throw new ConflictError("MESSAGE_CLOSED", "This conversation is closed. The parent can start a new one.");
      const now = new Date();
      const message = await db.message.create({
        data: { schoolId: authCtx.schoolId, threadId: id, authorKind: "STAFF", userId: authCtx.userId, asRecipient: actingAs(me, thread), body: input.body },
        select: { id: true },
      });
      await attachMessageImages(db, authCtx.schoolId, { kind: "STAFF", id: authCtx.userId }, input.imageIds, message.id);
      const flagged = await checkSafeguarding(db, authCtx.schoolId, id, message.id, input.body);
      await db.messageThread.update({ where: { id }, data: { lastMessageAt: now, lastMessageBy: "STAFF" } });
      await markRead(db, authCtx.schoolId, id, authCtx.userId, now);
      await audit(db, authCtx, req, "message.reply", id, { messageId: message.id, images: input.imageIds.length, safeguarding: flagged });
      return { messageId: message.id, flagged };
    });
    await this.alerts.toGuardian(authCtx.schoolId, id, sent.messageId);
    if (sent.flagged) await this.alerts.toAdmins(authCtx.schoolId, id, "SAFEGUARDING_WORDS", null);
    return this.getAfterSend(authCtx, id);
  }

  /** Passes the conversation to another recipient, who then sees all of it. The one who passed keeps it. */
  async pass(authCtx: AuthContext, id: string, input: PassMessageInput, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    await withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const thread = await loadVisible(db, me, authCtx.schoolId, id);
      if (thread.status !== "OPEN") throw new ConflictError("MESSAGE_CLOSED", "This conversation is closed.");
      const option = (await passOptions(db, authCtx.schoolId, thread)).find((o) => o.recipient === input.recipient);
      if (!option) throw new ValidationError("This conversation cannot be passed to them.");
      const recipientUserId = input.recipient === "CLASS_TEACHER" ? option.userId : null;
      await db.messagePass.create({
        data: { schoolId: authCtx.schoolId, threadId: id, recipient: input.recipient, recipientUserId, passedByUserId: authCtx.userId },
      });
      await audit(db, authCtx, req, "message.pass", id, { recipient: input.recipient });
    });
    return this.get(authCtx, id);
  }

  /** "I'm handling this", so two people do not reply twice. */
  async markHandled(authCtx: AuthContext, id: string, input: MarkHandledInput, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    await withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      await loadVisible(db, me, authCtx.schoolId, id);
      await db.messageThread.update({ where: { id }, data: { handledByUserId: input.handled ? authCtx.userId : null } });
      await audit(db, authCtx, req, input.handled ? "message.handled" : "message.unhandled", id, {});
    });
    return this.get(authCtx, id);
  }

  async close(authCtx: AuthContext, id: string, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    await withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      await loadVisible(db, me, authCtx.schoolId, id);
      const done = await db.messageThread.updateMany({
        where: { id, schoolId: authCtx.schoolId, status: "OPEN" },
        data: { status: "CLOSED", closedAt: new Date(), closedByUserId: authCtx.userId },
      });
      if (done.count !== 1) throw new ConflictError("MESSAGE_CLOSED", "This conversation is already closed.");
      await audit(db, authCtx, req, "message.close", id, {});
    });
    return this.get(authCtx, id);
  }

  /** CP8.2: any member of staff on the conversation may flag it for the owner and admins. */
  async flag(authCtx: AuthContext, id: string, input: FlagMessageInput, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_ROLES);
    const flagged = await withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      await loadVisible(db, me, authCtx.schoolId, id);
      const reportedUserId = await resolveReportedUserId(db, authCtx.schoolId, id, authCtx.userId, input.reportedUserId);
      const fresh = await flagThread(db, authCtx.schoolId, id, { reason: "STAFF_FLAG", note: input.note ?? null, byKind: "STAFF", byId: authCtx.userId, reportedUserId });
      if (fresh) await audit(db, authCtx, req, "message.flag", id, { note: input.note !== undefined });
      return fresh;
    });
    if (flagged) await this.alerts.toAdmins(authCtx.schoolId, id, "STAFF_FLAG", authCtx.userId);
    return this.get(authCtx, id);
  }

  /** CP8.2: an overseer (owner/admin/Principal/Head, never a deputy) clears a flag. */
  async clearFlag(authCtx: AuthContext, id: string, req: RequestContext): Promise<StaffMessageThreadSummaryDto> {
    await assertUserActiveAndHasOneOf(authCtx, OVERSEE_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const thread = await loadVisible(db, me, authCtx.schoolId, id);
      if (!thread.flaggedAt) throw new ConflictError("MESSAGE_NOT_FLAGGED", "This conversation is not flagged.");
      await db.messageThread.update({
        where: { id },
        data: { flaggedAt: null, flagReason: null, flagNote: null, flaggedByKind: null, flaggedById: null, reportedUserId: null },
      });
      await audit(db, authCtx, req, "message.flag-clear", id, { reason: thread.flagReason });
      // The admin may no longer see it, so return what they had, unflagged.
      const names = await userNames(db, authCtx.schoolId, [thread.handledByUserId, thread.recipientUserId, ...thread.passes.map((p) => p.recipientUserId)]);
      return summary({ ...thread, flaggedAt: null, flagReason: null, flagNote: null, reportedUserId: null }, names, false, me);
    });
  }

  /** The school office starts a conversation with one parent (§17.8 answer 2). */
  async officeStart(authCtx: AuthContext, input: OfficeStartMessageInput, req: RequestContext): Promise<StaffMessageThreadDto> {
    await assertUserActiveAndHasOneOf(authCtx, OFFICE_START_ROLES);
    const created = await withTenant(authCtx.schoolId, async (db) => {
      // The thread is addressed to the starter's own group so the parent's
      // reply lands back with them: leadership for Principal/Head/deputies,
      // OFFICE for Secretary/Inbox/admin, and counsellor-own (OFFICE named
      // to themselves) for a Guidance Counsellor.
      const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
      const start = startRecipient(me);
      const guardian = await db.guardian.findFirst({ where: { id: input.guardianId, schoolId: authCtx.schoolId }, select: { id: true } });
      if (!guardian) throw new NotFoundError("Parent not found.");
      if (input.studentId) {
        const link = await db.studentGuardian.findFirst({ where: { guardianId: guardian.id, studentId: input.studentId }, select: { id: true } });
        if (!link) throw new ValidationError("Choose one of this parent's children.");
      }
      const now = new Date();
      const thread = await db.messageThread.create({
        data: {
          schoolId: authCtx.schoolId,
          guardianId: guardian.id,
          studentId: input.studentId,
          recipient: start.recipient,
          recipientUserId: start.recipientUserId,
          subject: input.subject,
          startedByUserId: authCtx.userId,
          lastMessageAt: now,
          lastMessageBy: "STAFF",
        },
        select: { id: true },
      });
      const message = await db.message.create({
        data: { schoolId: authCtx.schoolId, threadId: thread.id, authorKind: "STAFF", userId: authCtx.userId, asRecipient: start.recipient, body: input.body },
        select: { id: true },
      });
      const flagged = await checkSafeguarding(db, authCtx.schoolId, thread.id, message.id, input.body);
      await markRead(db, authCtx.schoolId, thread.id, authCtx.userId, now);
      await audit(db, authCtx, req, "message.office-start", thread.id, { child: input.studentId !== null, safeguarding: flagged });
      return { threadId: thread.id, messageId: message.id, flagged };
    });
    await this.alerts.toGuardian(authCtx.schoolId, created.threadId, created.messageId);
    if (created.flagged) await this.alerts.toAdmins(authCtx.schoolId, created.threadId, "SAFEGUARDING_WORDS", null);
    return this.getAfterSend(authCtx, created.threadId);
  }

  /** Parents to write to, for the office: by name or phone, with their children. */
  async searchGuardians(authCtx: AuthContext, q: string): Promise<MessageGuardianOptionDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, OFFICE_START_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const words = q.split(/\s+/).filter(Boolean).slice(0, 3);
      const rows = await db.guardian.findMany({
        where: {
          schoolId: authCtx.schoolId,
          AND: words.map((w) => ({
            OR: [
              { firstName: { contains: w, mode: "insensitive" as const } },
              { lastName: { contains: w, mode: "insensitive" as const } },
              { phone: { contains: w } },
            ],
          })),
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        take: 20,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phone: true,
          students: { select: { student: { select: { id: true, firstName: true, lastName: true, status: true } } } },
        },
      });
      return rows.map((g) => ({
        id: g.id,
        name: `${g.firstName} ${g.lastName}`.trim(),
        phone: g.phone,
        children: g.students
          .filter((s) => s.student.status === "ACTIVE")
          .map((s) => ({ id: s.student.id, name: `${s.student.firstName} ${s.student.lastName}`.trim() })),
      }));
    });
  }

  /**
   * The thread as the sender sees it just after sending. Normally get();
   * but a leadership sender whose own message matched a safeguarding word
   * has just become the reported person and visibleTo now hides the
   * thread from them. Their message is already sent, so failing here
   * would invite a duplicate retry: return the thread they wrote in,
   * with flag/matches suppressed (detail/summary), and every later read
   * goes through visibleTo as usual.
   */
  private async getAfterSend(authCtx: AuthContext, id: string): Promise<StaffMessageThreadDto> {
    try {
      return await this.get(authCtx, id);
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
      return withTenant(authCtx.schoolId, async (db) => {
        const thread = await db.messageThread.findFirst({ where: { id, schoolId: authCtx.schoolId }, select: THREAD_SELECT });
        if (!thread || !thread.flaggedAt || thread.reportedUserId !== authCtx.userId) throw err;
        const me = await messagingIdentity(db, authCtx.schoolId, authCtx.userId);
        return this.detail(db, authCtx, me, thread);
      });
    }
  }

  private async detail(db: Db, authCtx: AuthContext, me: StaffMessagingIdentity, thread: ThreadRow): Promise<StaffMessageThreadDto> {
    const messages = await db.message.findMany({
      where: { threadId: thread.id },
      orderBy: { createdAt: "asc" },
      select: { id: true, authorKind: true, userId: true, asRecipient: true, body: true, createdAt: true, safeguardingMatch: true },
    });
    const images = await messageImageLinks(db, this.storage, authCtx.schoolId, messages.map((m) => m.id));
    // A reported overseer reaching detail only via getAfterSend (their own
    // safeguarding-matched message) gets no overseer extras.
    const overseer = me.overseer && !(thread.flaggedAt && thread.reportedUserId === authCtx.userId);
    const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { name: true } });
    const placement = thread.student ? await childPlacement(db, authCtx.schoolId, thread.student.id) : null;
    const secondary = placement?.secondary ?? false;
    const names = await userNames(db, authCtx.schoolId, [
      thread.handledByUserId,
      thread.recipientUserId,
      ...thread.passes.flatMap((p) => [p.recipientUserId, p.passedByUserId]),
      ...messages.map((m) => m.userId),
    ]);
    const writers = await db.user.findMany({
      where: { schoolId: authCtx.schoolId, id: { in: messages.map((m) => m.userId).filter((v): v is string => !!v) } },
      select: { id: true, firstName: true, lastName: true },
    });
    const writer = new Map(writers.map((w) => [w.id, w]));
    const guardianName = `${thread.guardian.firstName} ${thread.guardian.lastName}`.trim();
    return {
      ...summary(thread, names, false, me),
      guardian: { id: thread.guardian.id, name: guardianName, phone: thread.guardian.phone, relationship: thread.guardian.relationship },
      child: thread.student ? { id: thread.student.id, name: `${thread.student.firstName} ${thread.student.lastName}`.trim(), className: placement?.armName ?? null } : null,
      messages: messages.map((m) =>
        m.authorKind === "GUARDIAN"
          ? { id: m.id, mine: false, author: guardianName, body: m.body, images: images.get(m.id) ?? [], sentAt: m.createdAt, writtenBy: null }
          : {
              id: m.id,
              mine: m.userId === authCtx.userId,
              author: staffAuthorLabel(m.asRecipient!, writer.get(m.userId!) ?? null, { secondary, schoolName: school.name }),
              body: m.body,
              images: images.get(m.id) ?? [],
              sentAt: m.createdAt,
              writtenBy: names.get(m.userId!) ?? null,
            },
      ),
      passes: thread.passes.map((p) => ({ to: target(p.recipient, p.recipientUserId, names), by: names.get(p.passedByUserId) ?? "A member of staff", at: p.createdAt })),
      closedAt: thread.closedAt,
      passOptions: thread.status === "OPEN" ? (await passOptions(db, authCtx.schoolId, thread)).map(({ userId: _u, ...o }) => o) : [],
      canClose: thread.status === "OPEN",
      canClearFlag: overseer && thread.flaggedAt !== null,
      safeguardingMessageIds: overseer ? messages.filter((m) => m.safeguardingMatch).map((m) => m.id) : [],
      reportablePeople: thread.flaggedAt ? [] : await reportablePeople(db, authCtx.schoolId, thread.id, authCtx.userId),
    };
  }
}

/** A conversation this member of staff may see, or not found. */
async function loadVisible(db: Db, me: StaffMessagingIdentity, schoolId: string, id: string): Promise<ThreadRow> {
  const thread = await db.messageThread.findFirst({ where: { AND: [visibleTo(me, schoolId), { id }] }, select: THREAD_SELECT });
  if (!thread) throw new NotFoundError("Conversation not found.");
  return thread;
}

/** Which recipient a starter's new conversation is addressed to (see officeStart). */
function startRecipient(me: StaffMessagingIdentity): { recipient: MessageRecipient; recipientUserId: string | null } {
  const k = me.roleKeys;
  if (k.has("principal") || k.has("vice_principal")) return { recipient: "PRINCIPAL", recipientUserId: null };
  if (k.has("head_teacher") || k.has("assistant_head_teacher")) return { recipient: "HEAD_TEACHER", recipientUserId: null };
  if (k.has("guidance_counsellor") && !k.has("secretary") && !k.has("inbox_officer") && !k.has("owner") && !k.has("admin")) {
    return { recipient: "OFFICE", recipientUserId: me.userId };
  }
  return { recipient: "OFFICE", recipientUserId: null };
}

/** Which recipient the writer answers as: the first of the conversation's recipients they belong to. */
function actingAs(me: StaffMessagingIdentity, thread: ThreadRow): MessageRecipient {
  const targets = [{ recipient: thread.recipient, recipientUserId: thread.recipientUserId }, ...thread.passes];
  for (const t of targets) {
    if (t.recipientUserId ? t.recipientUserId === me.userId : me.groups.has(t.recipient)) return t.recipient;
  }
  // The person who started it answers again in its own recipient name,
  // even with no group of their own (counsellor-own, secretary-started).
  if (thread.startedByUserId === me.userId) return thread.recipient;
  // Someone who passed it on, or wrote in it before, answering again.
  for (const g of ["PRINCIPAL", "HEAD_TEACHER", "BURSAR", "ADMIN", "OFFICE"] as const) if (me.groups.has(g)) return g;
  if (thread.recipient === "CLASS_TEACHER" || thread.passes.some((p) => p.recipientUserId === me.userId)) return "CLASS_TEACHER";
  throw new ForbiddenError("You cannot reply to this conversation.");
}

/** The recipients a conversation may be passed to: the group recipients
 * (leadership groups include deputies, OFFICE includes the Secretary) and
 * the child's class teacher. Passing TO a Guidance Counsellor is not
 * expressible in the recipient enum/DTO yet — see messages.shared.ts. */
async function passOptions(db: Db, schoolId: string, thread: ThreadRow): Promise<(MessageRecipientOptionDto & { userId: string | null })[]> {
  const already = new Set([thread.recipient, ...thread.passes.map((p) => p.recipient)]);
  const out: (MessageRecipientOptionDto & { userId: string | null })[] = [];
  const placement = thread.student ? await childPlacement(db, schoolId, thread.student.id) : null;
  if (placement?.classTeacher && !already.has("CLASS_TEACHER")) {
    out.push({ recipient: "CLASS_TEACHER", label: messageRecipientLabel("CLASS_TEACHER", { secondary: placement.secondary ?? false }), name: placement.classTeacher.name, userId: placement.classTeacher.id });
  }
  for (const r of ["BURSAR", "PRINCIPAL", "HEAD_TEACHER", "ADMIN", "OFFICE"] as const) {
    if (already.has(r)) continue;
    if ((await holdersOf(db, schoolId, r)).length === 0) continue;
    out.push({ recipient: r, label: messageRecipientLabel(r), name: null, userId: null });
  }
  return out;
}

function isUnread(thread: { lastMessageBy: string; lastMessageAt: Date }, lastReadAt: Date | undefined): boolean {
  return thread.lastMessageBy === "GUARDIAN" && (!lastReadAt || lastReadAt < thread.lastMessageAt);
}

async function countUnread(db: Db, userId: string, visible: Prisma.MessageThreadWhereInput): Promise<number> {
  const rows = await db.messageThread.findMany({
    where: { AND: [visible, { status: "OPEN", lastMessageBy: "GUARDIAN" }] },
    select: { lastMessageAt: true, lastMessageBy: true, reads: { where: { readerKind: "STAFF", readerId: userId }, select: { lastReadAt: true } } },
    take: 500,
  });
  return rows.filter((r) => isUnread(r, r.reads[0]?.lastReadAt)).length;
}

export async function markRead(db: Db, schoolId: string, threadId: string, userId: string, at = new Date()): Promise<void> {
  await db.messageRead.upsert({
    where: { threadId_readerKind_readerId: { threadId, readerKind: "STAFF", readerId: userId } },
    create: { schoolId, threadId, readerKind: "STAFF", readerId: userId, lastReadAt: at },
    update: { lastReadAt: at },
  });
}

async function userNames(db: Db, schoolId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (wanted.length === 0) return new Map();
  const users = await db.user.findMany({ where: { schoolId, id: { in: wanted } }, select: { id: true, firstName: true, lastName: true } });
  return new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));
}

function target(recipient: MessageRecipient, userId: string | null, names: Map<string, string>): string {
  if (recipient === "CLASS_TEACHER") return `Class teacher${userId && names.get(userId) ? ` (${names.get(userId)})` : ""}`;
  return messageRecipientLabel(recipient);
}

function summary(r: ThreadRow, names: Map<string, string>, unread: boolean, me: StaffMessagingIdentity): StaffMessageThreadSummaryDto {
  const guardianName = `${r.guardian.firstName} ${r.guardian.lastName}`.trim();
  const childName = r.student ? `${r.student.firstName} ${r.student.lastName}`.trim() : null;
  return {
    id: r.id,
    subject: r.subject,
    withLabel: childName ? `${guardianName}, about ${childName}` : guardianName,
    childName,
    guardianName,
    status: r.status as "OPEN" | "CLOSED",
    lastMessageAt: r.lastMessageAt,
    lastMessageBy: r.lastMessageBy as "GUARDIAN" | "STAFF",
    unread,
    addressedTo: [target(r.recipient, r.recipientUserId, names), ...r.passes.map((p) => target(p.recipient, p.recipientUserId, names))],
    handledBy: r.handledByUserId ? (names.get(r.handledByUserId) ?? "A member of staff") : null,
    // Why it was flagged is for the owner and admins only: the person a
    // parent reported should not learn it from their own inbox.
    flag:
      r.flaggedAt && r.flagReason && me.groups.has("ADMIN") && r.reportedUserId !== me.userId
        ? { reason: r.flagReason as MessageFlagReason, label: MESSAGE_FLAG_LABEL[r.flagReason as MessageFlagReason], note: r.flagNote, at: r.flaggedAt }
        : null,
  };
}

async function audit(db: Db, authCtx: AuthContext, req: RequestContext, action: string, threadId: string, metadata: Record<string, unknown>) {
  await db.auditLog.create({
    data: {
      schoolId: authCtx.schoolId,
      userId: authCtx.userId,
      action,
      entityType: "message_thread",
      entityId: threadId,
      ipAddress: req.ipAddress,
      metadata: metadata as Prisma.InputJsonValue,
    },
  });
}
