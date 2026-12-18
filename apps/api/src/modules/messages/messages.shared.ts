import type { Prisma, PrismaClient } from "@school-kit/db";
import { messageRecipientLabel, sickbayDayOf, type MessageRecipient } from "@school-kit/types";

// Phase 9 / CP8.1 — who a conversation belongs to (docs/modules/phase-9.md
// §17.8). The rule the owner set: ONLY the recipient a parent chose, anyone
// it is passed to, and anyone who has written in it see a conversation. No
// other member of staff, including other admins.
//
// A recipient is a GROUP resolved from roles at the time of reading:
//   CLASS_TEACHER  one person, fixed on the thread (recipient_user_id);
//   BURSAR         holders of the bursar role;
//   PRINCIPAL      the appointed principal(s);
//   HEAD_TEACHER   the appointed head teacher(s);
//   ADMIN          the owner and admins;
//   OFFICE         the Inbox officers and the Secretary, or the owner and
//                  admins when the school has neither.
//
// Sprint 3 role expansion (Voclain, 2026-12-18): the recipient enum has no
// deputy/counsellor values, so deputies answer for their leadership group
// (Vice Principal -> PRINCIPAL, Assistant Head Teacher -> HEAD_TEACHER) and
// the Secretary answers for OFFICE. A Guidance Counsellor has no group: a
// conversation they start is OFFICE with recipient_user_id = themselves,
// which visibleTo/recipientsOf treat as named-person-only ("counsellor
// own"), never as the whole office. Passing a conversation TO a counsellor
// cannot be expressed until the recipient enum/DTO gains a counsellor (or
// named-person) value — types + schema, outside this slice.
// Flagged conversations are overseen by owner/admin/Principal/Head Teacher
// only; deputies reply/start as leadership but never see flagged threads
// by virtue of their appointment and do not hold messages.oversee.
// Sprint 3 reported-person exclusion: message_threads.reported_user_id
// records whom a flag is about when that is identifiable at flag time
// (message-safety.ts inferReportedUserId). While a thread is flagged, a
// reported leadership user (owner/admin/Principal/Head Teacher/deputy)
// cannot see it at all — not as overseer, not as a participant — nor its
// flagged count or safeguarding matches, and cannot clear its flag.
// Ordinary participants (teacher/bursar/…) keep their existing access and
// still never see why it was flagged. Inference is deliberately narrow
// (message-safety.ts): a generic inbox addressee (office/admin/bursar) and
// a guardian's safeguarding-word message never identify a reported person
// — the recipient is who the parent is asking for help — and the school's
// sole overseer is never excluded, or nobody could see or clear the flag.
// Remaining blocker: the report/flag flow never asks the reporter to name
// a person, so with several staff authors (or several group holders and
// no reply yet) reported_user_id stays NULL and no exclusion applies;
// naming the reported person in the DTO/UI is the follow-up that closes
// that gap.

type Db = PrismaClient;

/** Every role that can be written to; the service narrows each to its own conversations. */
export const MESSAGE_ROLE_KEYS = ["owner", "admin", "teacher", "bursar", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary", "inbox_officer"] as const;

export interface StaffMessagingIdentity {
  userId: string;
  /** Every role key this person holds (for start-recipient choice). */
  roleKeys: Set<string>;
  /** Owner/admin/Principal/Head Teacher: may see and clear flagged conversations. Deputies may not. */
  overseer: boolean;
  /** The groups this person answers for, other than CLASS_TEACHER (which is per thread). */
  groups: Set<MessageRecipient>;
}

const ADMIN_KEYS = ["owner", "admin"];
export const OVERSEER_KEYS = ["owner", "admin", "principal", "head_teacher"];
const OFFICE_KEYS = ["inbox_officer", "secretary"];
/** Leadership for reported-person exclusion: overseers plus deputies. */
const LEADERSHIP_KEYS = [...OVERSEER_KEYS, "vice_principal", "assistant_head_teacher"];

/** Whether the school has anyone answering the office (Inbox officer or Secretary). */
export async function hasOfficeHolders(db: Db, schoolId: string): Promise<boolean> {
  const n = await db.user.count({ where: { schoolId, isActive: true, roles: { some: { role: { key: { in: OFFICE_KEYS } } } } } });
  return n > 0;
}

export async function messagingIdentity(db: Db, schoolId: string, userId: string): Promise<StaffMessagingIdentity> {
  const user = await db.user.findFirst({
    where: { id: userId, schoolId },
    select: { roles: { select: { role: { select: { key: true } } } } },
  });
  const keys = new Set((user?.roles ?? []).map((r) => r.role.key));
  const groups = new Set<MessageRecipient>();
  const isAdmin = ADMIN_KEYS.some((k) => keys.has(k));
  if (keys.has("bursar")) groups.add("BURSAR");
  // Leadership groups: deputies answer alongside the person they deputise for.
  if (keys.has("principal") || keys.has("vice_principal")) groups.add("PRINCIPAL");
  if (keys.has("head_teacher") || keys.has("assistant_head_teacher")) groups.add("HEAD_TEACHER");
  if (isAdmin) groups.add("ADMIN");
  if (OFFICE_KEYS.some((k) => keys.has(k)) || (isAdmin && !(await hasOfficeHolders(db, schoolId)))) groups.add("OFFICE");
  // Guidance Counsellor: deliberately no group — own started/named threads only.
  return { userId, roleKeys: keys, overseer: OVERSEER_KEYS.some((k) => keys.has(k)), groups };
}

/** The conversations this member of staff may see. */
export function visibleTo(me: StaffMessagingIdentity, schoolId: string): Prisma.MessageThreadWhereInput {
  const groups = [...me.groups];
  const leadership = LEADERSHIP_KEYS.some((k) => me.roleKeys.has(k));
  return {
    schoolId,
    // Reported-person exclusion: a flagged thread about this leadership
    // user is invisible to them on every path below (participant and
    // overseer alike) until another overseer clears the flag. Written as
    // an explicit OR, not NOT: reported_user_id is nullable and SQL
    // NOT (… AND reported_user_id = me) is NULL, not true, when nobody
    // was recorded as reported — that would hide ambiguous flags too.
    ...(leadership
      ? { AND: [{ OR: [{ flaggedAt: null }, { reportedUserId: null }, { reportedUserId: { not: me.userId } }] }] }
      : {}),
    OR: [
      // A group thread with recipient_user_id set is named-person-only
      // (counsellor-own), not the whole group.
      { recipient: { in: groups }, recipientUserId: null },
      { recipientUserId: me.userId },
      { startedByUserId: me.userId },
      { passes: { some: { OR: [{ recipient: { in: groups }, recipientUserId: null }, { recipientUserId: me.userId }, { passedByUserId: me.userId }] } } },
      { messages: { some: { userId: me.userId } } },
      // CP8.2 + Sprint 3: a flagged conversation is open to overseers
      // (owner/admin/Principal/Head Teacher only — never deputies) so they
      // can act on the flag.
      ...(me.overseer ? [{ flaggedAt: { not: null } }] : []),
    ],
  };
}

/** The user ids who may see a conversation now: whom to tell of a parent's message. */
export async function recipientsOf(
  db: Db,
  schoolId: string,
  thread: {
    recipient: MessageRecipient;
    recipientUserId: string | null;
    startedByUserId?: string | null;
    flaggedAt?: Date | null;
    reportedUserId?: string | null;
    passes: { recipient: MessageRecipient; recipientUserId: string | null; passedByUserId: string }[];
  },
): Promise<string[]> {
  const ids = new Set<string>();
  const targets = [{ recipient: thread.recipient, recipientUserId: thread.recipientUserId }, ...thread.passes];
  const officers = await hasOfficeHolders(db, schoolId);
  for (const t of targets) {
    // Named-person target (class teacher, or counsellor-own): that person only.
    if (t.recipientUserId) {
      ids.add(t.recipientUserId);
      continue;
    }
    if (t.recipient === "CLASS_TEACHER") continue;
    for (const id of await holdersOf(db, schoolId, t.recipient, officers)) ids.add(id);
  }
  for (const p of thread.passes) ids.add(p.passedByUserId);
  // Whoever started it is told of the parent's reply, even when the thread
  // is addressed to a group they do not belong to (secretary/counsellor).
  if (thread.startedByUserId) ids.add(thread.startedByUserId);
  // Never alert the reported person about a flagged thread about them.
  if (thread.flaggedAt && thread.reportedUserId) ids.delete(thread.reportedUserId);
  const active = await db.user.findMany({ where: { schoolId, isActive: true, id: { in: [...ids] } }, select: { id: true } });
  return active.map((u) => u.id);
}

/** Active holders of a group recipient. */
export async function holdersOf(db: Db, schoolId: string, recipient: Exclude<MessageRecipient, "CLASS_TEACHER">, officers?: boolean): Promise<string[]> {
  const keys: string[] =
    recipient === "BURSAR"
      ? ["bursar"]
      : recipient === "PRINCIPAL"
        ? ["principal", "vice_principal"]
        : recipient === "HEAD_TEACHER"
          ? ["head_teacher", "assistant_head_teacher"]
          : recipient === "ADMIN"
            ? ADMIN_KEYS
            : (officers ?? (await hasOfficeHolders(db, schoolId)))
              ? OFFICE_KEYS
              : ADMIN_KEYS;
  const users = await db.user.findMany({
    where: { schoolId, isActive: true, roles: { some: { role: { key: { in: keys } } } } },
    select: { id: true },
  });
  return users.map((u) => u.id);
}

/** The child's class arm this term, its class teacher, and whether it is secondary (JSS, SSS). */
export async function childPlacement(db: Db, schoolId: string, studentId: string) {
  const enrollment = await db.enrollment.findFirst({
    where: { schoolId, studentId, term: { isCurrent: true } },
    select: {
      classArm: {
        select: {
          name: true,
          classTeacherId: true,
          classTeacher: { select: { id: true, firstName: true, lastName: true, isActive: true } },
          classLevel: { select: { stage: true } },
        },
      },
    },
  });
  const arm = enrollment?.classArm;
  return {
    armName: arm?.name ?? null,
    secondary: arm ? arm.classLevel.stage === "JSS" || arm.classLevel.stage === "SSS" : null,
    classTeacher: arm?.classTeacher && arm.classTeacher.isActive ? { id: arm.classTeacher.id, name: `${arm.classTeacher.firstName} ${arm.classTeacher.lastName}`.trim() } : null,
  };
}

/** How a staff message is signed to the family: "Mrs Okafor, Form teacher", or "<School> office". */
export function staffAuthorLabel(asRecipient: MessageRecipient, writer: { firstName: string; lastName: string } | null, opts: { secondary: boolean; schoolName: string }): string {
  if (asRecipient === "OFFICE") return messageRecipientLabel("OFFICE", { schoolName: opts.schoolName });
  const role = messageRecipientLabel(asRecipient, { secondary: opts.secondary });
  const name = writer ? `${writer.firstName} ${writer.lastName}`.trim() : "";
  return name ? `${name}, ${role}` : role;
}

/** The start of today in Lagos, as a moment. Lagos is UTC+1. */
export function lagosDayStart(now = new Date()): Date {
  return new Date(`${sickbayDayOf(now)}T00:00:00+01:00`);
}

/** The Lagos calendar day, as a DATE. */
export function lagosToday(): Date {
  return new Date(`${sickbayDayOf(new Date())}T00:00:00.000Z`);
}

/** Open conversations this member of staff may see whose last message is a parent's, unread by them. */
export async function unreadMessagesFor(db: Db, schoolId: string, userId: string): Promise<number> {
  const me = await messagingIdentity(db, schoolId, userId);
  const rows = await db.messageThread.findMany({
    where: { AND: [visibleTo(me, schoolId), { status: "OPEN", lastMessageBy: "GUARDIAN" }] },
    select: { lastMessageAt: true, reads: { where: { readerKind: "STAFF", readerId: userId }, select: { lastReadAt: true } } },
    take: 500,
  });
  return rows.filter((r) => !r.reads[0] || r.reads[0].lastReadAt < r.lastMessageAt).length;
}

/** CP8.2: flagged conversations, for overseers (owner/admin/Principal/Head); 0 for deputies and anyone else. */
export async function flaggedMessagesFor(db: Db, schoolId: string, userId: string): Promise<number> {
  const me = await messagingIdentity(db, schoolId, userId);
  if (!me.overseer) return 0;
  // A flag about this overseer does not count for them.
  return db.messageThread.count({
    where: { schoolId, flaggedAt: { not: null }, OR: [{ reportedUserId: null }, { reportedUserId: { not: userId } }] },
  });
}
