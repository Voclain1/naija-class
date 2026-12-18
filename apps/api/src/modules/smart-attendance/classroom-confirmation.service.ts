import { randomUUID } from "node:crypto";

import { Injectable } from "@nestjs/common";
import { withTenant, type ClassroomConfirmationEvent, type PrismaClient } from "@school-kit/db";
import {
  BaseError, ConflictError, ForbiddenError, NotFoundError, ValidationError,
  type ClassroomConfirmationOutcome, type ClassroomConfirmationReason,
  type PresenceClassroomConfirmQrInput, type PresenceClassroomConfirmResultDto,
  type PresenceClassroomQuickRosterInput, type PresenceClassroomQuickRosterResultDto,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { resolveSchoolCode } from "../../common/slug/school-code.js";
import {
  fullName, loadRoster, parseIsoDate, resolveTermForDate,
} from "../attendance/shared/attendance-shared.util.js";
import { lagosToday } from "../id-cards/id-cards.service.js";
import { getTeacherScope } from "../teacher-scope/teacher-scope.helper.js";
import {
  actor, audit, lock, parseCardCredential, policyForScan, presenceGrants,
} from "./smart-attendance.service.js";

// Classroom confirmation writes (Smart Attendance Phase 2, 2026-12-16).
//
// The same signed student ID card that works at the gate confirms classroom
// attendance here; quick-roster confirms a reviewed selection in one batch.
// Both are register writes with provenance: the mark carries its source and
// every attempt that reaches a known student/card lands in the append-only
// classroom_confirmation_events ledger, idempotency-keyed so retries replay
// the stored outcome.
//
// Conflict policy (never silently overwrite): no mark -> PRESENT with the
// confirmation source. PRESENT/LATE already marked -> ALREADY_CONFIRMED,
// mark and source untouched. ABSENT/EXCUSED already marked -> CONFLICT,
// mark untouched; the teacher corrects through the traditional register,
// which restamps the mark MANUAL_REGISTER. The ledger keeps every attempt
// either way, including after a later correction.
//
// Gate and classroom stay separate checkpoints: nothing here reads or
// writes gate presence, and a missing scan never becomes an absence.

class ClassroomCardError extends BaseError {
  readonly httpStatus = 404;
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type Source = "STUDENT_QR" | "QUICK_ROSTER";

interface StudentRef {
  studentId: string;
  displayName: string;
  admissionNumber: string;
}

const outcomeCounts = (results: PresenceClassroomConfirmResultDto[]) => {
  const counts: Record<ClassroomConfirmationOutcome, number> = {
    CONFIRMED: 0, ALREADY_CONFIRMED: 0, CONFLICT: 0, REJECTED: 0,
  };
  for (const result of results) counts[result.outcome] += 1;
  return counts;
};

@Injectable()
export class ClassroomConfirmationService {
  /** Confirm one student by scanning their existing ID card. Present-tense:
   *  the school day is the Africa/Lagos today, never a backdated scan. */
  async confirmQr(
    ctx: AuthContext,
    classArmId: string,
    input: PresenceClassroomConfirmQrInput,
  ): Promise<PresenceClassroomConfirmResultDto> {
    const day = input.day ?? lagosToday();
    if (day !== lagosToday()) {
      throw new ValidationError(
        "CLASSROOM_SCAN_DAY",
        "A card scan confirms today's classroom attendance. Use quick roster or the register for another day.",
      );
    }
    const parsed = parseCardCredential(input.credential);
    // Resolved before the transaction (it is a cross-tenant slug lookup),
    // but only revealed after the access gate below.
    const wrongSchool = parsed
      ? (await resolveSchoolCode(parsed.slug))?.schoolId !== ctx.schoolId
      : false;
    try {
      return await withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      // Access first: an unauthorised caller learns nothing about the card
      // or the school's Smart Attendance switch.
      await this.assertClassroomAccess(db, ctx, classArmId);
      await policyForScan(db, ctx.schoolId);
      if (!parsed) {
        throw new ClassroomCardError("CLASSROOM_CARD_INVALID", "That QR code is not a SchoolKit ID card.");
      }
      if (wrongSchool) {
        throw new ClassroomCardError(
          "CLASSROOM_CARD_WRONG_SCHOOL",
          "That card belongs to another school.",
        );
      }
      const dateObj = parseIsoDate(day);
      const term = await resolveTermForDate(db, dateObj);

      await lock(db, ctx.schoolId, `classroom-event:${input.id}`);
      const prior = await db.classroomConfirmationEvent.findUnique({
        where: { schoolId_id: { schoolId: ctx.schoolId, id: input.id } },
      });
      if (prior) {
        if (prior.actorId !== ctx.userId || prior.classArmId !== classArmId ||
            prior.source !== "STUDENT_QR" || prior.cardId !== parsed.cardId) {
          throw new ConflictError(
            "CLASSROOM_IDEMPOTENCY_CONFLICT",
            "This request ID belongs to another classroom confirmation.",
          );
        }
        return this.resultFromEvent(db, ctx, prior, true);
      }

      const card = await this.loadCard(db, ctx.schoolId, parsed.cardId);
      if (!card) {
        // Valid signature and slug, but no such card row in this school:
        // indistinguishable from a forgery to the scanner, on purpose.
        throw new ClassroomCardError("CLASSROOM_CARD_INVALID", "That QR code is not a SchoolKit ID card.");
      }
      const student = card.studentId ? await this.loadStudent(db, ctx.schoolId, card.studentId) : null;

      const reject = async (reason: ClassroomConfirmationReason) => {
        const event = await this.recordEvent(db, ctx, {
          id: input.id, idempotencyKey: input.id, studentId: card.studentId,
          classArmId, termId: term.id, dateObj, source: "STUDENT_QR",
          cardId: card.id, outcome: "REJECTED", reason, registerStatus: null,
        });
        return this.result(db, ctx, event, student, false);
      };

      if (card.status === "CANCELLED") return reject("CARD_REVOKED");
      if (card.status === "REPLACED") return reject("CARD_REPLACED");
      if (card.holderKind !== "STUDENT" || !card.studentId || !student) return reject("CARD_NOT_STUDENT");
      if (day < card.yearStart || day > card.yearEnd) return reject("CARD_EXPIRED");
      if (student.status !== "ACTIVE") return reject("STUDENT_INACTIVE");

      const roster = await loadRoster(db, classArmId, term.id, dateObj);
      if (!roster.some((s) => s.id === student.id)) return reject("WRONG_CLASS");

      return this.confirmStudent(db, ctx, {
        eventId: input.id, idempotencyKey: input.id, batchId: null,
        student: { studentId: student.id, displayName: fullName(student), admissionNumber: student.admissionNumber },
        classArmId, termId: term.id, day, dateObj, source: "STUDENT_QR", cardId: card.id,
      });
      });
    } catch (error) {
      // Invalid and wrong-school credentials never reach the ledger (no
      // trusted student to attach one to); the attempt is audited in its
      // own transaction, since the refusal rolled the first one back.
      if (error instanceof ClassroomCardError) {
        await this.auditRefusal(ctx, classArmId, error.code);
      }
      throw error;
    }
  }

  /** Confirm a reviewed selection of roster students in one batch. Each
   *  student gets their own ledger event and outcome; one student's
   *  conflict never blocks the rest. */
  async confirmQuickRoster(
    ctx: AuthContext,
    classArmId: string,
    input: PresenceClassroomQuickRosterInput,
  ): Promise<PresenceClassroomQuickRosterResultDto> {
    const day = input.day ?? lagosToday();
    return withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await this.assertClassroomAccess(db, ctx, classArmId);
      await policyForScan(db, ctx.schoolId);
      const dateObj = parseIsoDate(day);
      const term = await resolveTermForDate(db, dateObj);

      await lock(db, ctx.schoolId, `classroom-batch:${input.id}`);
      const prior = await db.classroomConfirmationEvent.findMany({
        where: { schoolId: ctx.schoolId, batchId: input.id },
        orderBy: { ordinal: "asc" },
      });
      if (prior.length > 0) {
        const priorIds = prior.map((e) => e.studentId).sort();
        const wantedIds = [...input.studentIds].sort();
        if (prior.some((e) => e.actorId !== ctx.userId || e.classArmId !== classArmId ||
              e.source !== "QUICK_ROSTER" || e.schoolDay.getTime() !== dateObj.getTime()) ||
            JSON.stringify(priorIds) !== JSON.stringify(wantedIds)) {
          throw new ConflictError(
            "CLASSROOM_IDEMPOTENCY_CONFLICT",
            "This request ID belongs to another quick-roster confirmation.",
          );
        }
        const byStudent = new Map(prior.map((e) => [e.studentId, e]));
        const results: PresenceClassroomConfirmResultDto[] = [];
        for (const studentId of input.studentIds) {
          results.push(await this.resultFromEvent(db, ctx, byStudent.get(studentId)!, true));
        }
        return { day, classArmId, replayed: true, results, counts: outcomeCounts(results) };
      }

      const roster = await loadRoster(db, classArmId, term.id, dateObj);
      const rosterById = new Map(roster.map((s) => [s.id, s]));
      const students = await db.student.findMany({
        where: { schoolId: ctx.schoolId, id: { in: input.studentIds } },
        select: {
          id: true, firstName: true, middleName: true, lastName: true,
          admissionNumber: true, status: true,
        },
      });
      const studentById = new Map(students.map((s) => [s.id, s]));

      const results: PresenceClassroomConfirmResultDto[] = [];
      for (const studentId of input.studentIds) {
        const student = studentById.get(studentId);
        const ref: StudentRef | null = student
          ? { studentId: student.id, displayName: fullName(student), admissionNumber: student.admissionNumber }
          : null;
        const reject = async (reason: ClassroomConfirmationReason) => {
          const event = await this.recordEvent(db, ctx, {
            id: randomUUID(), idempotencyKey: `${input.id}:${studentId}`,
            // The requested id, even when unknown: batch replay compares
            // the stored set with the retried set.
            batchId: input.id, studentId,
            classArmId, termId: term.id, dateObj, source: "QUICK_ROSTER",
            cardId: null, outcome: "REJECTED", reason, registerStatus: null,
          });
          return this.result(db, ctx, event, ref, false);
        };
        if (!student || !rosterById.has(studentId)) {
          // Unknown id and other-class student answer the same way: the
          // roster is the boundary, and ids outside it stay invisible.
          results.push(await reject("NOT_ON_ROSTER"));
        } else if (student.status !== "ACTIVE") {
          results.push(await reject("STUDENT_INACTIVE"));
        } else {
          results.push(await this.confirmStudent(db, ctx, {
            eventId: randomUUID(), idempotencyKey: `${input.id}:${studentId}`,
            batchId: input.id, student: ref!, classArmId, termId: term.id,
            day, dateObj, source: "QUICK_ROSTER", cardId: null,
          }));
        }
      }
      return { day, classArmId, replayed: false, results, counts: outcomeCounts(results) };
    });
  }

  /** The shared write: lock the student-day, apply the conflict policy,
   *  stamp source on a fresh mark, ledger the attempt. */
  private async confirmStudent(
    db: PrismaClient,
    ctx: AuthContext,
    args: {
      eventId: string; idempotencyKey: string; batchId: string | null;
      student: StudentRef; classArmId: string; termId: string;
      day: string; dateObj: Date; source: Source; cardId: string | null;
    },
  ): Promise<PresenceClassroomConfirmResultDto> {
    await lock(db, ctx.schoolId, `classroom:${args.student.studentId}:${args.day}`);
    const [mark] = await db.$queryRaw<{
      status: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED";
      source: "MANUAL_REGISTER" | "STUDENT_QR" | "QUICK_ROSTER";
      marked_at: Date;
    }[]>`
      SELECT status, source, marked_at FROM attendance_records
      WHERE school_id = ${ctx.schoolId} AND student_id = ${args.student.studentId}
        AND date = ${args.dateObj}
      FOR UPDATE`;

    let outcome: ClassroomConfirmationOutcome;
    let registerStatus: PresenceClassroomConfirmResultDto["classroomStatus"];
    let confirmationSource: PresenceClassroomConfirmResultDto["confirmationSource"];
    let confirmedAt: string | null;

    if (!mark) {
      const now = new Date();
      await db.attendanceRecord.create({
        data: {
          schoolId: ctx.schoolId, studentId: args.student.studentId,
          classArmId: args.classArmId, termId: args.termId, date: args.dateObj,
          status: "PRESENT", source: args.source, markedBy: ctx.userId, markedAt: now,
        },
      });
      outcome = "CONFIRMED";
      registerStatus = "PRESENT";
      confirmationSource = args.source;
      confirmedAt = now.toISOString();
    } else if (mark.status === "PRESENT" || mark.status === "LATE") {
      outcome = "ALREADY_CONFIRMED";
      registerStatus = mark.status;
      confirmationSource = mark.source;
      confirmedAt = mark.marked_at.toISOString();
    } else {
      outcome = "CONFLICT";
      registerStatus = mark.status;
      confirmationSource = mark.source;
      confirmedAt = mark.marked_at.toISOString();
    }

    const event = await this.recordEvent(db, ctx, {
      id: args.eventId, idempotencyKey: args.idempotencyKey, batchId: args.batchId,
      studentId: args.student.studentId, classArmId: args.classArmId,
      termId: args.termId, dateObj: args.dateObj, source: args.source,
      cardId: args.cardId, outcome, reason: null, registerStatus,
    });
    await audit(db, ctx, "classroom.confirmation", event.id, "classroom_confirmation_event", {
      classArmId: args.classArmId, day: args.day, source: args.source, outcome,
    });
    return {
      outcome, reason: null, replayed: false, day: args.day,
      classArmId: args.classArmId, source: args.source, student: args.student,
      classroomStatus: registerStatus, confirmationSource, confirmedAt,
    };
  }

  private async recordEvent(
    db: PrismaClient,
    ctx: AuthContext,
    args: {
      id: string; idempotencyKey: string; batchId?: string | null;
      studentId: string | null; classArmId: string; termId: string;
      dateObj: Date; source: Source; cardId: string | null;
      outcome: ClassroomConfirmationOutcome;
      reason: ClassroomConfirmationReason | null;
      registerStatus: PresenceClassroomConfirmResultDto["classroomStatus"];
    },
  ): Promise<ClassroomConfirmationEvent> {
    return db.classroomConfirmationEvent.create({
      data: {
        id: args.id, schoolId: ctx.schoolId, studentId: args.studentId,
        classArmId: args.classArmId, termId: args.termId, schoolDay: args.dateObj,
        source: args.source, actorId: ctx.userId, cardId: args.cardId,
        outcome: args.outcome, reason: args.reason,
        registerStatus: args.registerStatus,
        idempotencyKey: args.idempotencyKey, batchId: args.batchId ?? null,
      },
    });
  }

  private async result(
    db: PrismaClient,
    ctx: AuthContext,
    event: ClassroomConfirmationEvent,
    student: { id: string; firstName: string; middleName: string | null; lastName: string; admissionNumber: string } | StudentRef | null,
    replayed: boolean,
  ): Promise<PresenceClassroomConfirmResultDto> {
    const ref: StudentRef | null = student
      ? "studentId" in student
        ? student
        : { studentId: student.id, displayName: fullName(student), admissionNumber: student.admissionNumber }
      : null;
    return this.resultFromEvent(db, ctx, event, replayed, ref);
  }

  /** Rebuild the answer from a ledger row: the stored outcome, with the
   *  register's current mark beside it (a later correction shows honestly). */
  private async resultFromEvent(
    db: PrismaClient,
    ctx: AuthContext,
    event: ClassroomConfirmationEvent,
    replayed: boolean,
    ref?: StudentRef | null,
  ): Promise<PresenceClassroomConfirmResultDto> {
    let student = ref ?? null;
    if (!student && event.studentId) {
      const row = await this.loadStudent(db, ctx.schoolId, event.studentId);
      if (row) {
        student = { studentId: row.id, displayName: fullName(row), admissionNumber: row.admissionNumber };
      }
    }
    const mark = event.studentId
      ? await db.attendanceRecord.findFirst({
          where: { schoolId: ctx.schoolId, studentId: event.studentId, date: event.schoolDay },
          select: { status: true, source: true, markedAt: true },
        })
      : null;
    return {
      outcome: event.outcome as ClassroomConfirmationOutcome,
      reason: event.reason as ClassroomConfirmationReason | null,
      replayed,
      day: event.schoolDay.toISOString().slice(0, 10),
      classArmId: event.classArmId,
      source: event.source as Source,
      student,
      // Current register state only: a removed mark reports null, never
      // the event's historical registerStatus snapshot.
      classroomStatus: mark?.status ?? null,
      confirmationSource: mark?.source ?? null,
      confirmedAt: mark?.markedAt.toISOString() ?? null,
    };
  }

  /** Same gate as the Phase 1 classroom view and the daily register: the
   *  arm's form teacher or owner/admin. Subject teacher 403, anyone else
   *  (presence.read, gate operator, other form teacher) 404. */
  private async assertClassroomAccess(db: PrismaClient, ctx: AuthContext, classArmId: string) {
    const arm = await db.classArm.findFirst({
      where: { id: classArmId, schoolId: ctx.schoolId, isActive: true },
      select: { id: true, classTeacherId: true },
    });
    if (!arm) throw new NotFoundError("Class arm not found.");
    const grants = await presenceGrants(db, ctx);
    if (grants.administer || arm.classTeacherId === ctx.userId) return;
    const scope = await getTeacherScope(db, ctx.userId);
    if (scope.classArms.some((a) => a.id === classArmId)) {
      throw new ForbiddenError("Only the form teacher can confirm classroom attendance for this class.");
    }
    throw new NotFoundError("Class arm not found.");
  }

  /** The card row and its academic-year validity window, shared-locked so
   *  cancellation/replacement serializes with the scan (as at the gate). */
  private async loadCard(db: PrismaClient, schoolId: string, cardId: string) {
    const [card] = await db.$queryRaw<{
      id: string; holder_kind: "STUDENT" | "STAFF"; student_id: string | null;
      status: "ACTIVE" | "CANCELLED" | "REPLACED";
      year_start: Date; year_end: Date;
    }[]>`
      SELECT c.id, c.holder_kind, c.student_id, c.status,
             y.start_date AS year_start, y.end_date AS year_end
      FROM id_cards c
      JOIN academic_years y ON y.school_id = c.school_id AND y.id = c.academic_year_id
      WHERE c.school_id = ${schoolId} AND c.id = ${cardId}
      FOR SHARE OF c, y`;
    if (!card) return null;
    return {
      id: card.id, holderKind: card.holder_kind, studentId: card.student_id,
      status: card.status,
      yearStart: card.year_start.toISOString().slice(0, 10),
      yearEnd: card.year_end.toISOString().slice(0, 10),
    };
  }

  private async loadStudent(db: PrismaClient, schoolId: string, studentId: string) {
    const [student] = await db.$queryRaw<{
      id: string; first_name: string; middle_name: string | null;
      last_name: string; admission_number: string; status: string;
    }[]>`
      SELECT id, first_name, middle_name, last_name, admission_number, status
      FROM students WHERE school_id = ${schoolId} AND id = ${studentId}
      FOR SHARE`;
    if (!student) return null;
    return {
      id: student.id, firstName: student.first_name, middleName: student.middle_name,
      lastName: student.last_name, admissionNumber: student.admission_number,
      status: student.status,
    };
  }

  private async auditRefusal(ctx: AuthContext, classArmId: string, code: string) {
    await withTenant(ctx.schoolId, async (db) => {
      await actor(db, ctx);
      await audit(db, ctx, "classroom.confirmation.refused", classArmId, "class_arm", { code });
    }).catch(() => undefined);
  }
}
