import { Injectable } from "@nestjs/common";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import {
  BULK_STUDENT_CONFLICT_CODE,
  POSSIBLE_DUPLICATE_STUDENT_CODE,
  POSSIBLE_DUPLICATE_STUDENTS_CODE,
  deriveGuardianPortalStatus,
  hasAdmissionHealth,
  HEALTH_PROFILE_FIELDS,
  ConflictError,
  type BulkCreateStudentsInput,
  type BulkCreateStudentsResponse,
  type BulkPossibleDuplicateDetails,
  type BulkStudentConflictDetails,
  type PossibleDuplicateStudentDetails,
  NotFoundError,
  ValidationError,
  type CreateStudentInput,
  type GraduateStudentInput,
  type ListStudentsQuery,
  type ReactivateStudentInput,
  type StudentDetailDto,
  type StudentDto,
  type StudentListResponse,
  SECTION_STAGES,
  type StudentSlideoverSummaryDto,
  type UpdateStudentInput,
  type WithdrawStudentInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { removeTransportAfterWithdrawal } from "../transport/transport.service";
import { removeHostelBedsAfterWithdrawal } from "../hostels/hostel.service";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { financeVisibilityFor } from "../../common/auth/finance-visibility";
import { assertRoomForStudents } from "../../common/plans/plan-limits";
import { ensureDefaultArmForLevelId } from "../../common/academic/default-arm";
import { NO_CURRENT_TERM_MESSAGE, resolveEnrollmentTerm } from "../../common/academic/current-term";
import {
  admissionYear,
  assignAdmissionNumbers,
  loadNumbering,
} from "./admission-numbers";
import {
  dateOnlyKey,
  findPossibleDuplicates,
  POSSIBLE_DUPLICATE_SELECT,
  type PossibleDuplicateRowMatch,
} from "./possible-duplicates";
import {
  insertEnrollmentInTx,
  loadCurrentEnrollmentForStudent,
  loadCurrentEnrollmentsForStudents,
} from "../enrollments/enrollments.service";

export interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// Audit-action naming — singular resource, dotted verb (locked in slice 1).
const AUDIT = {
  create: "student.create",
  update: "student.update",
  withdraw: "student.withdraw",
  graduate: "student.graduate",
  reactivate: "student.reactivate",
} as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export const STUDENT_READ_ROLES = [
  "owner", "admin", "principal", "head_teacher", "vice_principal",
  "assistant_head_teacher", "exam_officer", "guidance_counsellor", "secretary",
] as const;

/** Roles whose student read is the full record (front office / welfare / oversight). */
const STUDENT_FULL_READ_ROLES = [
  "owner", "admin", "principal", "head_teacher", "vice_principal",
  "assistant_head_teacher", "guidance_counsellor", "secretary",
] as const;

/**
 * Sprint 3 (M8): the Exam Officer needs a roster — name, admission number,
 * class, status, photo for identification — not a child's full bio or
 * guardian contacts. Minimised applies when exam_officer is the caller's
 * only student-read duty (a Teacher+Exam Officer included: the teacher
 * roster is a separate scoped surface, not this whole-school list).
 * Holding any full-read role alongside it keeps the full record.
 */
export function isExamOfficerOnlyStudentRead(roleKeys: readonly string[]): boolean {
  return (
    roleKeys.includes("exam_officer") &&
    !STUDENT_FULL_READ_ROLES.some((role) => roleKeys.includes(role))
  );
}

/**
 * Field filtering for the minimised roster. Sensitive fields are nulled
 * rather than faked; StudentDto still types dateOfBirth/admittedAt/
 * nationality as non-null, so widening those DTO fields (or a dedicated
 * roster DTO) is a follow-up for the types owner — the wire must not carry
 * the real values in the meantime.
 */
export function minimiseStudentDtoForExamOfficer<T extends StudentDto>(dto: T): T {
  return {
    ...dto,
    dateOfBirth: null,
    address: null,
    phone: null,
    email: null,
    religion: null,
    stateOfOrigin: null,
    nationality: null,
    admittedAt: null,
    withdrawnAt: null,
    graduatedAt: null,
    notes: null,
    createdAt: null,
    updatedAt: null,
  } as unknown as T;
}

type TenantDb = Parameters<Parameters<typeof withTenant>[1]>[0];

async function resolveRoleKeysInTx(db: TenantDb, userId: string): Promise<string[]> {
  const grants = await db.userRole.findMany({
    where: { userId },
    select: { role: { select: { key: true } } },
  });
  return grants.map((g) => g.role.key);
}

@Injectable()
export class StudentsService {
  // ----------------------------------------------------------------------
  // list — cursor-paginated, id ASC.
  //
  // Cursor is on `id` (UUID) rather than (lastName, firstName, id) because
  // status changes do not move ids — a student withdrawn between page-1
  // and page-2 is still on the next page in the same position. Spec
  // accepts the cosmetic trade-off (alphabetical paging would require a
  // composite cursor; out of scope for cp2).
  //
  // Slice 9: `classArmId` is now a real filter (joins through Enrollment
  // to the student's CURRENT-term enrollment); `academicYearId` stays
  // accepted-but-unused until a more nuanced "ever-enrolled-in-year"
  // filter is requested. The current-arm column is populated by ONE
  // batched query (loadCurrentEnrollmentsForStudents) — see the slice-9
  // cp1 "no N+1" spec.
  // ----------------------------------------------------------------------
  async list(
    authCtx: AuthContext,
    query: ListStudentsQuery,
  ): Promise<StudentListResponse> {
    await assertUserActiveAndHasOneOf(authCtx, STUDENT_READ_ROLES);

    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

    return withTenant(authCtx.schoolId, async (db) => {
      const where: Prisma.StudentWhereInput = {};
      if (query.status) where.status = query.status;
      if (query.cursor) where.id = { gt: query.cursor };
      if (query.search) {
        const s = query.search.trim();
        where.OR = [
          { admissionNumber: { contains: s, mode: "insensitive" } },
          { lastName: { contains: s, mode: "insensitive" } },
          { firstName: { contains: s, mode: "insensitive" } },
        ];
      }
      // Slice 9: filter by current-term enrollment's classArmId. Uses
      // the Enrollment relation with `term.isCurrent=true` so the
      // filter restricts to students enrolled in that arm THIS term.
      if (query.classArmId || (query.section && query.section !== "all")) {
        where.enrollments = {
          some: {
            ...(query.classArmId ? { classArmId: query.classArmId } : {}),
            ...(query.section && query.section !== "all"
              ? { classArm: { classLevel: { stage: { in: SECTION_STAGES[query.section] } } } }
              : {}),
            term: { isCurrent: true },
          },
        };
      }

      // Fetch limit + 1 so we know if there's a next page without a count.
      const rows = await db.student.findMany({
        where,
        select: STUDENT_SELECT,
        orderBy: { id: "asc" },
        take: limit + 1,
      });

      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const cursor = hasNext ? page[page.length - 1].id : undefined;

      // Slice 9: single batched query for current enrollments. ONE
      // round-trip regardless of page size. The slice-9 cp1 spec
      // counts queries to prove this is N+1-free.
      const studentIds = page.map((r) => r.id);
      const currentEnrollments = await loadCurrentEnrollmentsForStudents(
        db,
        studentIds,
      );

      const minimised = isExamOfficerOnlyStudentRead(
        await resolveRoleKeysInTx(db, authCtx.userId),
      );
      return {
        data: page.map((row) => {
          const dto = {
            ...toStudentDto(row),
            currentEnrollment: currentEnrollments.get(row.id) ?? null,
          };
          return minimised ? minimiseStudentDtoForExamOfficer(dto) : dto;
        }),
        meta: cursor === undefined ? {} : { cursor },
      };
    });
  }

  // ----------------------------------------------------------------------
  // findById — Student detail + linked guardians (populated by slice 5).
  //
  // Returns guardians as StudentGuardianRefDto[] — the "guardian from a
  // student's POV" shape declared in StudentDetailDto. Phone is included
  // because the admin detail view needs it for the "call this guardian"
  // contact card; the redactor masks it before Sentry ships it. Email is
  // included so the Guardians tab can disable the portal-invite action
  // with an explanation instead of round-tripping to learn
  // GUARDIAN_HAS_NO_EMAIL.
  // ----------------------------------------------------------------------
  async findById(authCtx: AuthContext, id: string): Promise<StudentDetailDto> {
    await assertUserActiveAndHasOneOf(authCtx, STUDENT_READ_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.student.findUnique({
        where: { id },
        select: {
          ...STUDENT_SELECT,
          guardians: {
            select: {
              id: true,
              isPrimary: true,
              canPickup: true,
              guardian: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  relationship: true,
                  phone: true,
                  email: true,
                  // Portal facts — passwordHash is read only to derive the
                  // hasPassword boolean below and never reaches the DTO.
                  passwordHash: true,
                  portalDisabledAt: true,
                  invitations: {
                    select: { acceptedAt: true, revokedAt: true, expiresAt: true },
                  },
                },
              },
            },
          },
        },
      });
      if (!row) throw new NotFoundError("Student not found.");
      const minimised = isExamOfficerOnlyStudentRead(
        await resolveRoleKeysInTx(db, authCtx.userId),
      );
      // Slice 9: include currentEnrollment in the detail response.
      // One additional query (the join shape is non-trivial enough that
      // a Prisma `include` on the student.findUnique would also be one
      // round-trip; we use the shared helper for parity with the list path).
      const currentEnrollment = await loadCurrentEnrollmentForStudent(db, id);
      const detail = {
        ...toStudentDto(row),
        currentEnrollment,
        // Exam Officer roster read: no guardian contacts at all.
        guardians: minimised ? [] : row.guardians.map((link) => ({
          id: link.guardian.id,
          linkId: link.id,
          firstName: link.guardian.firstName,
          lastName: link.guardian.lastName,
          relationship: link.guardian.relationship,
          phone: link.guardian.phone,
          email: link.guardian.email,
          portalStatus: deriveGuardianPortalStatus({
            portalDisabled: link.guardian.portalDisabledAt !== null,
            hasEmail: link.guardian.email !== null,
            hasPassword: link.guardian.passwordHash !== null,
            invitations: link.guardian.invitations,
          }).status,
          isPrimary: link.isPrimary,
          canPickup: link.canPickup,
        })),
      };
      return minimised ? minimiseStudentDtoForExamOfficer(detail) : detail;
    });
  }

  // ----------------------------------------------------------------------
  // slideoverSummary — the Students slideover's gated sections in one lazy
  // one-record read. Every section is decided here, server-side; a null
  // section means "not for this caller" and the client draws nothing.
  //
  // - Attendance: the roles the attendance summary read already includes
  //   (owner/admin/leadership; a teacher's scope is their own arms on the
  //   teacher surface, never this whole-school roster). Secretary,
  //   guidance counsellor and exam officer get null, as today.
  // - Finance: a default finance viewer (owner/admin/bursar) or a
  //   finance-visibility grant. Outstanding follows the invoices option
  //   (the student-balances gate), wallet the student_credit option.
  //   Balances are totalDue − totalPaid over billed invoices, the same
  //   canonical figures the finance search shows; wallet is the credit
  //   ledger sum. Nothing is computed in the frontend.
  // - Health: a boolean for owner/admin/health officer only, with no
  //   health content — the record opens on the full profile, audited.
  // ----------------------------------------------------------------------
  async slideoverSummary(
    authCtx: AuthContext,
    id: string,
  ): Promise<StudentSlideoverSummaryDto> {
    await assertUserActiveAndHasOneOf(authCtx, STUDENT_READ_ROLES);

    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findFirst({
        where: { id, schoolId: authCtx.schoolId },
        select: { id: true },
      });
      if (!student) throw new NotFoundError("Student not found.");

      const roleKeys = await resolveRoleKeysInTx(db, authCtx.userId);
      const minimised = isExamOfficerOnlyStudentRead(roleKeys);
      const canOpenHealth = roleKeys.some((key) =>
        ["owner", "admin", "health_officer"].includes(key),
      );

      const ATTENDANCE_ROLES = [
        "owner", "admin", "principal", "head_teacher", "vice_principal",
        "assistant_head_teacher",
      ];
      let attendance: StudentSlideoverSummaryDto["attendance"] = null;
      if (!minimised && roleKeys.some((key) => ATTENDANCE_ROLES.includes(key))) {
        const term = await db.term.findFirst({
          where: { schoolId: authCtx.schoolId, isCurrent: true },
          select: { id: true, name: true },
        });
        if (term) {
          const grouped = await db.attendanceRecord.groupBy({
            by: ["status"],
            where: { schoolId: authCtx.schoolId, studentId: id, termId: term.id },
            _count: { _all: true },
          });
          const count = (status: string) =>
            grouped.find((g) => g.status === status)?._count._all ?? 0;
          const presentCount = count("PRESENT");
          const absentCount = count("ABSENT");
          const lateCount = count("LATE");
          const excusedCount = count("EXCUSED");
          const daysMarked = presentCount + absentCount + lateCount + excusedCount;
          attendance = {
            termName: term.name,
            daysMarked,
            presentCount,
            absentCount,
            lateCount,
            excusedCount,
            // (PRESENT + LATE) / daysMarked in Int hundredths, EXCUSED in
            // the denominator — the attendance summary's policy (Q7 i).
            attendanceRate:
              daysMarked === 0
                ? null
                : Math.round(((presentCount + lateCount) * 10_000) / daysMarked),
          };
        }
      }

      let finance: StudentSlideoverSummaryDto["finance"] = null;
      if (!minimised) {
        const visibility = await financeVisibilityFor(db, {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          roleKeys,
        });
        const canOutstanding =
          visibility.isDefaultFinanceViewer ||
          visibility.explicitOptions.includes("invoices");
        const canWallet =
          visibility.isDefaultFinanceViewer ||
          visibility.explicitOptions.includes("student_credit");
        if (canOutstanding || canWallet) {
          let outstandingKobo: number | null = null;
          let walletKobo: number | null = null;
          if (canOutstanding) {
            const invoices = await db.invoice.findMany({
              where: {
                schoolId: authCtx.schoolId,
                studentId: id,
                status: { notIn: ["DRAFT", "CANCELLED", "REFUNDED"] },
              },
              select: { totalDue: true, totalPaid: true },
            });
            outstandingKobo = invoices.reduce(
              (sum, invoice) => sum + Math.max(0, invoice.totalDue - invoice.totalPaid),
              0,
            );
          }
          if (canWallet) {
            const credit = await db.studentCreditEntry.aggregate({
              where: { schoolId: authCtx.schoolId, studentId: id },
              _sum: { amountKobo: true },
            });
            walletKobo = credit._sum.amountKobo ?? 0;
          }
          finance = { outstandingKobo, walletKobo };
        }
      }

      return { studentId: id, attendance, finance, canOpenHealth };
    });
  }

  // ----------------------------------------------------------------------
  // create
  // ----------------------------------------------------------------------
  async create(
    authCtx: AuthContext,
    input: CreateStudentInput,
    reqCtx: RequestContext,
  ): Promise<StudentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    if (input.creationRequestId) {
      const prior = await withTenant(authCtx.schoolId, (db) => db.student.findUnique({
        where: { schoolId_creationRequestId: { schoolId: authCtx.schoolId, creationRequestId: input.creationRequestId! } },
        select: STUDENT_SELECT,
      }));
      if (prior) return toStudentDto(prior);
    }

    try {
      return await withTenant(authCtx.schoolId, async (db) => {
        // A typed admission number already in use is a hard refusal and
        // keeps precedence over the soft duplicate warning below (#629),
        // as it does in bulkCreate. The unique constraint still has the
        // last word if another request lands between here and the insert.
        if (input.admissionNumber) {
          const taken = await db.student.findFirst({
            where: { schoolId: authCtx.schoolId, admissionNumber: input.admissionNumber },
            select: { id: true },
          });
          if (taken) {
            throw new ConflictError(
              "ADMISSION_NUMBER_TAKEN",
              "A student with that admission number already exists.",
            );
          }
        }
        // #629: same first + last name and date of birth as a student
        // already on the roll (any status) warns before anything is
        // written. The idempotent-retry return above runs first, so a
        // retried create never warns against its own record. Confirming
        // resubmits with confirmDuplicate and the same creationRequestId.
        const [match] = await loadPossibleDuplicateMatches(db, authCtx.schoolId, [input]);
        const candidates = match?.candidates ?? [];
        if (candidates.length > 0 && input.confirmDuplicate !== true) {
          throw new ConflictError(
            POSSIBLE_DUPLICATE_STUDENT_CODE,
            candidates.length === 1
              ? "A student with the same name and date of birth is already on the roll. Nothing was added."
              : `${candidates.length} students with the same name and date of birth are already on the roll. Nothing was added.`,
            { candidates } satisfies PossibleDuplicateStudentDetails,
          );
        }
        return createStudentInTx(db, authCtx, input, reqCtx, {
          duplicateConfirmed:
            input.confirmDuplicate === true && candidates.length > 0 ? candidates.length : undefined,
        });
      });
    } catch (error) {
      // Two copies of the same request may race. The unique key chooses the
      // winner; after the losing transaction rolls back, return that winner.
      if (input.creationRequestId) {
        const prior = await withTenant(authCtx.schoolId, (db) => db.student.findUnique({
          where: { schoolId_creationRequestId: { schoolId: authCtx.schoolId, creationRequestId: input.creationRequestId! } },
          select: STUDENT_SELECT,
        }));
        if (prior) return toStudentDto(prior);
      }
      throw error;
    }
  }

  // ----------------------------------------------------------------------
  // bulkCreate — the bulk add grid's one request (POST /students/bulk).
  //
  // All or nothing. Every admission number is checked before anything is
  // written: one repeated within the request, or already on the school's
  // roll, fails the whole request with a 409 naming each row, so the grid can
  // mark exactly those rows and nothing is left half-created. Then one
  // multi-row INSERT and one multi-row audit INSERT, in the same transaction:
  // a fixed number of round trips whatever the row count, where the grid used
  // to send one request per student.
  // ----------------------------------------------------------------------
  async bulkCreate(
    authCtx: AuthContext,
    input: BulkCreateStudentsInput,
    reqCtx: RequestContext,
  ): Promise<BulkCreateStudentsResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    // Typed numbers only: a blank one is assigned below, after the checks.
    const typed = input.students.map((s) => s.admissionNumber);
    const conflicts: BulkStudentConflictDetails["rows"] = [];
    const firstSeen = new Map<string, number>();
    typed.forEach((n, index) => {
      if (!n) return;
      if (firstSeen.has(n)) conflicts.push({ index, reason: "REPEATED_IN_REQUEST" });
      else firstSeen.set(n, index);
    });

    return withTenant(authCtx.schoolId, async (db) => {
      const taken = await db.student.findMany({
        where: { admissionNumber: { in: [...firstSeen.keys()] } },
        select: { admissionNumber: true },
      });
      for (const { admissionNumber } of taken) {
        conflicts.push({ index: firstSeen.get(admissionNumber)!, reason: "TAKEN" });
      }
      if (conflicts.length > 0) {
        conflicts.sort((a, b) => a.index - b.index);
        throw new ConflictError(
          BULK_STUDENT_CONFLICT_CODE,
          conflicts.length === 1
            ? "One admission number is already in use. Nothing was added."
            : `${conflicts.length} admission numbers are already in use. Nothing was added.`,
          { rows: conflicts } satisfies BulkStudentConflictDetails,
        );
      }

      // #629: possible duplicates, checked only after the admission
      // numbers above (a hard conflict wins over a warning) and before
      // anything is written, so the batch stays all-or-nothing. A row
      // matches a student on the roll (any status) or another row in
      // this request; rows the admin already confirmed are let through.
      const confirmedRows = new Set(input.confirmDuplicateRows ?? []);
      const duplicateMatches = await loadPossibleDuplicateMatches(db, authCtx.schoolId, input.students);
      const unconfirmed = duplicateMatches.filter((m) => !confirmedRows.has(m.index));
      if (unconfirmed.length > 0) {
        throw new ConflictError(
          POSSIBLE_DUPLICATE_STUDENTS_CODE,
          unconfirmed.length === 1
            ? "One row may already be on the roll. Nothing was added."
            : `${unconfirmed.length} rows may already be on the roll. Nothing was added.`,
          { rows: unconfirmed } satisfies BulkPossibleDuplicateDetails,
        );
      }
      // Per-row confirmed counts for the audit metadata, by row index.
      const duplicateConfirmedCounts = input.students.map((_, index) => {
        const match = duplicateMatches.find((m) => m.index === index);
        return match && confirmedRows.has(index)
          ? match.candidates.length + match.relatedIndexes.length
          : undefined;
      });

      await assertRoomForStudents(db, authCtx.schoolId, input.students.length);

      // The batch's class: checked once, then placed with one insert below.
      const placement = input.enrollment ? await loadPlacement(db, authCtx.schoolId, input.enrollment) : null;

      // Blank numbers, in row order, when the school numbers automatically.
      const blanks = typed.flatMap((n, index) => (n ? [] : [index]));
      const numbers = [...typed];
      if (blanks.length > 0) {
        const numbering = await loadNumbering(db, authCtx.schoolId);
        if (!numbering) {
          throw new ValidationError(
            "ADMISSION_NUMBER_REQUIRED",
            blanks.length === 1
              ? "One row has no admission number. Enter it, or turn on automatic numbering in Settings."
              : `${blanks.length} rows have no admission number. Enter them, or turn on automatic numbering in Settings.`,
            { rows: blanks.map((index) => ({ index })) },
          );
        }
        const assigned = await assignAdmissionNumbers(
          db,
          authCtx.schoolId,
          numbering,
          blanks.map(() => ({ classCode: placement?.classCode })),
          { taken: new Set(firstSeen.keys()) },
        );
        blanks.forEach((index, k) => {
          numbers[index] = assigned[k];
        });
      }

      try {
        const inserted = await insertStudentBatchInTx(db, authCtx, input.students, numbers as string[], placement, reqCtx, {
          student: { via: "bulk" },
          enrollment: { via: "student-bulk-create" },
        }, duplicateConfirmedCounts);
        return { created: inserted.map((r) => r.student) };
      } catch (e) {
        // A row added between the check above and this insert.
        throw mapAdmissionNumberUniqueViolation(e);
      }
    });
  }

  // ----------------------------------------------------------------------
  // update — partial, status reachable directly. Named transitions
  // (withdraw / graduate / reactivate) use dedicated endpoints because
  // they also set/clear *At timestamps.
  // ----------------------------------------------------------------------
  async update(
    authCtx: AuthContext,
    id: string,
    input: UpdateStudentInput,
    reqCtx: RequestContext,
  ): Promise<StudentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.student.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError("Student not found.");

      const data: Prisma.StudentUpdateInput = {};
      if (input.admissionNumber !== undefined) data.admissionNumber = input.admissionNumber;
      if (input.firstName !== undefined) data.firstName = input.firstName;
      if (input.middleName !== undefined) data.middleName = input.middleName;
      if (input.lastName !== undefined) data.lastName = input.lastName;
      if (input.dateOfBirth !== undefined) {
        data.dateOfBirth = input.dateOfBirth;
        data.dateOfBirthUnknown = input.dateOfBirth === null;
      }
      if (input.gender !== undefined) data.gender = input.gender;
      if (input.photoUrl !== undefined) data.photoUrl = input.photoUrl;
      if (input.address !== undefined) data.address = input.address;
      if (input.phone !== undefined) data.phone = input.phone;
      if (input.email !== undefined) data.email = input.email;
      if (input.religion !== undefined) data.religion = input.religion;
      if (input.stateOfOrigin !== undefined) data.stateOfOrigin = input.stateOfOrigin;
      if (input.nationality !== undefined) data.nationality = input.nationality;
      if (input.status !== undefined) data.status = input.status;
      if (input.notes !== undefined) data.notes = input.notes;

      try {
        const updated = await db.student.update({
          where: { id },
          data,
          select: STUDENT_SELECT,
        });

        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT.update,
            entityType: "student",
            entityId: id,
            ipAddress: reqCtx.ipAddress,
            // `changed` lists field NAMES only — no values — so PII can't
            // leak through audit metadata.
            metadata: { changed: Object.keys(data) },
          },
        });

        return toStudentDto(updated);
      } catch (e) {
        throw mapAdmissionNumberUniqueViolation(e);
      }
    });
  }

  // ----------------------------------------------------------------------
  // withdraw — ACTIVE/INACTIVE/SUSPENDED → WITHDRAWN; sets withdrawnAt.
  // Rejects if already WITHDRAWN (409 ALREADY_WITHDRAWN); rejects if
  // GRADUATED (409 INVALID_TRANSITION) so a "graduated" mistake routes
  // through reactivate-first rather than silently overwriting.
  // ----------------------------------------------------------------------
  async withdraw(
    authCtx: AuthContext,
    id: string,
    input: WithdrawStudentInput,
    reqCtx: RequestContext,
  ): Promise<StudentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.student.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!existing) throw new NotFoundError("Student not found.");
      if (existing.status === "WITHDRAWN") {
        throw new ConflictError(
          "ALREADY_WITHDRAWN",
          "Student is already withdrawn.",
        );
      }
      if (existing.status === "GRADUATED") {
        throw new ConflictError(
          "INVALID_TRANSITION",
          "Cannot withdraw a graduated student. Reactivate first if this was an error.",
        );
      }

      const withdrawnAt = input.withdrawnAt ?? new Date();
      const updated = await db.student.update({
        where: { id },
        data: { status: "WITHDRAWN", withdrawnAt },
        select: STUDENT_SELECT,
      });

      // Slice 9 cascade — atomic in this same withTenant() tx so a
      // failure on the enrollment update rolls the student status
      // update back too. updateMany silently no-ops if there's no
      // current-term enrollment (a withdrawn-from-day-1 student); the
      // updated `count` lets the audit log record whether the cascade
      // actually flipped anything.
      const enrollmentCascade = await db.enrollment.updateMany({
        where: {
          studentId: id,
          term: { isCurrent: true },
          status: { not: "WITHDRAWN" },
        },
        data: { status: "WITHDRAWN", withdrawnAt },
      });

      // Phase 9 / CP5.2 — places on a bus in terms that start later are
      // freed, and their waiting transport charges voided, in this same
      // transaction (docs/modules/phase-9.md §13 CP5-D8).
      const transportPlacesRemoved = await removeTransportAfterWithdrawal(
        db,
        { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress },
        id,
        withdrawnAt,
      );
      // Phase 9 / CP6b.1 — beds in later terms are freed the same way, and
      // their waiting hostel charges voided (§15 CP6b-D3).
      const hostelBedsRemoved = await removeHostelBedsAfterWithdrawal(
        db,
        { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress },
        id,
        withdrawnAt,
      );

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.withdraw,
          entityType: "student",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            previousStatus: existing.status,
            withdrawnAt: withdrawnAt.toISOString(),
            reason: input.reason ?? null,
            // Slice 9: surface the cascade outcome in audit metadata so
            // forensic reads can tell whether the current-term row was
            // flipped or whether the student had no current enrollment.
            cascadedEnrollmentCount: enrollmentCascade.count,
            transportPlacesRemoved,
            hostelBedsRemoved,
          },
        },
      });

      return toStudentDto(updated);
    });
  }

  // ----------------------------------------------------------------------
  // graduate — ACTIVE/INACTIVE/SUSPENDED → GRADUATED; sets graduatedAt.
  // Rejects already-GRADUATED and WITHDRAWN (the latter symmetric to the
  // withdraw guard above).
  // ----------------------------------------------------------------------
  async graduate(
    authCtx: AuthContext,
    id: string,
    input: GraduateStudentInput,
    reqCtx: RequestContext,
  ): Promise<StudentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.student.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!existing) throw new NotFoundError("Student not found.");
      if (existing.status === "GRADUATED") {
        throw new ConflictError(
          "ALREADY_GRADUATED",
          "Student is already graduated.",
        );
      }
      if (existing.status === "WITHDRAWN") {
        throw new ConflictError(
          "INVALID_TRANSITION",
          "Cannot graduate a withdrawn student. Reactivate first if this was an error.",
        );
      }

      const graduatedAt = input.graduatedAt ?? new Date();
      const updated = await db.student.update({
        where: { id },
        data: { status: "GRADUATED", graduatedAt },
        select: STUDENT_SELECT,
      });

      // Slice 9 cascade — same atomicity guarantee as withdraw.
      const enrollmentCascade = await db.enrollment.updateMany({
        where: {
          studentId: id,
          term: { isCurrent: true },
          status: { not: "GRADUATED" },
        },
        data: { status: "GRADUATED" },
      });

      // As on withdrawal: bus places and beds in terms that start after the
      // graduation are freed, and their waiting charges voided.
      const leaver = { schoolId: authCtx.schoolId, userId: authCtx.userId, ipAddress: reqCtx.ipAddress };
      await removeTransportAfterWithdrawal(db, leaver, id, graduatedAt);
      await removeHostelBedsAfterWithdrawal(db, leaver, id, graduatedAt);

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.graduate,
          entityType: "student",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            previousStatus: existing.status,
            graduatedAt: graduatedAt.toISOString(),
            reason: input.reason ?? null,
            cascadedEnrollmentCount: enrollmentCascade.count,
          },
        },
      });

      return toStudentDto(updated);
    });
  }

  // ----------------------------------------------------------------------
  // reactivate — any non-ACTIVE → ACTIVE; clears withdrawnAt AND
  // graduatedAt (whichever was set). Rejects if already ACTIVE because
  // the action would be a silent no-op otherwise.
  // ----------------------------------------------------------------------
  async reactivate(
    authCtx: AuthContext,
    id: string,
    input: ReactivateStudentInput,
    reqCtx: RequestContext,
  ): Promise<StudentDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.student.findUnique({
        where: { id },
        select: { id: true, status: true },
      });
      if (!existing) throw new NotFoundError("Student not found.");
      if (existing.status === "ACTIVE") {
        throw new ConflictError(
          "ALREADY_ACTIVE",
          "Student is already active.",
        );
      }

      const updated = await db.student.update({
        where: { id },
        data: { status: "ACTIVE", withdrawnAt: null, graduatedAt: null },
        select: STUDENT_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.reactivate,
          entityType: "student",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            previousStatus: existing.status,
            reason: input?.reason ?? null,
          },
        },
      });

      return toStudentDto(updated);
    });
  }
}

// -------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------

export const STUDENT_SELECT = {
  id: true,
  admissionNumber: true,
  firstName: true,
  middleName: true,
  lastName: true,
  dateOfBirth: true,
  dateOfBirthUnknown: true,
  gender: true,
  photoUrl: true,
  photoUploadedAt: true,
  address: true,
  phone: true,
  email: true,
  religion: true,
  stateOfOrigin: true,
  nationality: true,
  status: true,
  admittedAt: true,
  withdrawnAt: true,
  graduatedAt: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.StudentSelect;

type StudentRow = Prisma.StudentGetPayload<{ select: typeof STUDENT_SELECT }>;

export function toStudentDto(row: StudentRow): StudentDto {
  return {
    id: row.id,
    admissionNumber: row.admissionNumber,
    firstName: row.firstName,
    middleName: row.middleName,
    lastName: row.lastName,
    dateOfBirth: row.dateOfBirth,
    dateOfBirthUnknown: row.dateOfBirthUnknown,
    gender: row.gender,
    photoUrl: row.photoUrl,
    hasPhoto: row.photoUploadedAt !== null,
    address: row.address,
    phone: row.phone,
    email: row.email,
    religion: row.religion,
    stateOfOrigin: row.stateOfOrigin,
    nationality: row.nationality,
    status: row.status,
    admittedAt: row.admittedAt,
    withdrawnAt: row.withdrawnAt,
    graduatedAt: row.graduatedAt,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ----------------------------------------------------------------------
// createStudentInTx — the body of create, inside the caller's transaction.
//
// Exported for Phase 9 / CP7.2's Admit (docs/modules/phase-9.md §16.8), so a
// child admitted from an application goes through exactly the same rules as
// one typed in: the plan's student cap, the admission-number rule (including
// the CLASS order) and the unique number, with the optional placement in the
// same transaction. The CALLER checks the role.
// ----------------------------------------------------------------------
export async function createStudentInTx(
  db: PrismaClient,
  authCtx: Pick<AuthContext, "schoolId" | "userId">,
  input: CreateStudentInput,
  reqCtx: RequestContext,
  // #629: how many possible duplicates the admin confirmed past, when the
  // caller ran the warning check. Count only in the audit metadata — never
  // the candidates themselves.
  opts?: { duplicateConfirmed?: number },
): Promise<StudentDto> {
  // The plan's student cap: blocks only under PLAN_ENFORCEMENT=enforce
  // (docs/modules/plans.md D3).
  await assertRoomForStudents(db, authCtx.schoolId, 1);

  // Placement by level resolves to the level's default arm (created if
  // absent) — arms are optional extras, never a prerequisite.
  const placement = input.enrollment
    ? await loadPlacement(db, authCtx.schoolId, input.enrollment)
    : null;

  // A blank number is SchoolKit's to give when the school numbers
  // automatically (docs/modules/admission-numbers.md); a typed one wins.
  let admissionNumber = input.admissionNumber;
  if (!admissionNumber) {
    const numbering = await loadNumbering(db, authCtx.schoolId);
    if (!numbering) {
      throw new ValidationError("ADMISSION_NUMBER_REQUIRED", "Enter the student's admission number.");
    }
    const classCode = placement?.classCode;
    [admissionNumber] = await assignAdmissionNumbers(db, authCtx.schoolId, numbering, [{ classCode }], {
      year: admissionYear(input.admittedAt ?? new Date()),
    });
  }

  try {
    const created = await db.student.create({
      data: {
        schoolId: authCtx.schoolId,
        admissionNumber: admissionNumber!,
        firstName: input.firstName,
        middleName: input.middleName ?? null,
        lastName: input.lastName,
        dateOfBirth: input.dateOfBirth ?? null,
        dateOfBirthUnknown: !input.dateOfBirth,
        gender: input.gender,
        photoUrl: input.photoUrl ?? null,
        address: input.address ?? null,
        phone: input.phone ?? null,
        email: input.email ?? null,
        religion: input.religion ?? null,
        stateOfOrigin: input.stateOfOrigin ?? null,
        nationality: input.nationality ?? "Nigerian",
        admittedAt: input.admittedAt ?? new Date(),
        notes: input.notes ?? null,
        creationRequestId: input.creationRequestId ?? null,
      },
      select: STUDENT_SELECT,
    });

    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: AUDIT.create,
        entityType: "student",
        entityId: created.id,
        ipAddress: reqCtx.ipAddress,
        // Audit metadata MUST stay free of identifying PII — see the
        // PII-redaction acceptance criterion in slice-4 cp2. Only the
        // admission number (school-assigned, non-identifying on its
        // own) and the gender bucket land here.
        metadata: {
          admissionNumber: created.admissionNumber,
          gender: created.gender,
          ...(opts?.duplicateConfirmed ? { duplicateConfirmed: opts.duplicateConfirmed } : {}),
        },
      },
    });

    // #630: guardian + health captured at admission, same transaction.
    await createAdmissionGuardianAndHealth(db, authCtx, created.id, input, reqCtx, "admission");

    // ---- optional placement, in the SAME transaction ----------------
    //
    // student-import-enrollment.md D6, applied to the single-student path:
    // all-or-nothing. If the enrollment fails — an inactive arm, a term
    // that vanished, a student already enrolled this term — the student
    // insert rolls back with it, and the admin sees one error instead of a
    // half-created record they now have to reason about.
    //
    // Absent `enrollment` is a first-class case, not a degraded one: a
    // school mid-admission legitimately holds unplaced students (D5).
    if (placement) {
      const enrollment = await insertEnrollmentInTx(db, authCtx.schoolId, {
        studentId: created.id,
        termId: placement.termId,
        classArmId: placement.classArmId,
      });

      // Audited as its own event rather than folded into the student's.
      // "Who put this child in this class, and when" is a question asked
      // of enrollments, and an auditor filtering on enrollment.create must
      // see this row alongside the ones the enrollments surface writes.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "enrollment.create",
          entityType: "enrollment",
          entityId: enrollment.id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            studentId: created.id,
            termId: enrollment.termId,
            classArmId: enrollment.classArmId,
            status: "ENROLLED",
            // Distinguishes this from an enrollment made on the
            // enrollments surface, which is what makes "did placing at
            // creation actually get used?" answerable later.
            via: "student-create",
          },
        },
      });
    }

    return toStudentDto(created);
  } catch (e) {
    throw mapAdmissionNumberUniqueViolation(e);
  }
}

// students has one unique-per-school constraint: (school_id, admission_number).
// Any P2002 from create / update is an admission-number collision. RLS hides
// the constraint name (see CLAUDE.md "RLS hides constraint name on uniqueness
// errors"), but this is the only unique on the table so the discriminator is
// unambiguous.
export function mapAdmissionNumberUniqueViolation(e: unknown): unknown {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return new ConflictError(
      "ADMISSION_NUMBER_TAKEN",
      "A student with that admission number already exists.",
    );
  }
  return e;
}

// #629: fetch the on-roll students these rows could duplicate — narrowed
// by date of birth, tenant-scoped explicitly (RLS also applies), any
// status — and match them with the shared rule.
async function loadPossibleDuplicateMatches(
  db: Prisma.TransactionClient,
  schoolId: string,
  rows: { firstName: string; lastName: string; dateOfBirth?: Date | null }[],
): Promise<PossibleDuplicateRowMatch[]> {
  // Unknown DOB cannot establish "same child" — those rows skip the warning
  // rather than matching on name alone (namesakes are common).
  const known = rows.flatMap((r, index) =>
    r.dateOfBirth ? [{ ...r, dateOfBirth: r.dateOfBirth, index }] : [],
  );
  if (known.length === 0) return [];
  const dobs = [...new Set(known.map((r) => dateOnlyKey(r.dateOfBirth)))];
  const existing = await db.student.findMany({
    where: {
      schoolId,
      dateOfBirth: { in: dobs.map((d) => new Date(`${d}T00:00:00.000Z`)) },
    },
    select: POSSIBLE_DUPLICATE_SELECT,
    orderBy: { id: "asc" },
  });
  return findPossibleDuplicates(known, existing).map((m) => ({
    ...m,
    index: known[m.index]!.index,
    relatedIndexes: m.relatedIndexes.map((i) => known[i]!.index),
  }));
}

// The bulk add's one class (POST /students/bulk `enrollment`), checked once:
// the same checks insertEnrollmentInTx makes per student.
export async function loadPlacement(
  db: Prisma.TransactionClient,
  schoolId: string,
  input: { termId?: string; classArmId?: string; classLevelId?: string },
): Promise<{ termId: string; academicYearId: string; classArmId: string; classCode: string }> {
  // Auto-enrol: a class with no term enrols into the current term. No
  // current term is a loud refusal (the caller's transaction rolls the
  // student back too) — never a silent roster-only student.
  const term = await resolveEnrollmentTerm(db, schoolId, input.termId);
  if (!term) {
    if (input.termId) throw new NotFoundError("Term not found.");
    throw new ValidationError("NO_CURRENT_TERM", NO_CURRENT_TERM_MESSAGE);
  }
  // A level alone is enough: resolve its seeded default arm, creating it
  // if the level somehow has none. Arms are optional extras.
  if (input.classLevelId) {
    const arm = await ensureDefaultArmForLevelId(db, schoolId, input.classLevelId);
    return { termId: term.id, academicYearId: term.academicYearId, classArmId: arm.id, classCode: arm.code };
  }
  const arm = await db.classArm.findUnique({
    where: { id: input.classArmId! },
    select: { isActive: true, classLevel: { select: { code: true } } },
  });
  if (!arm) throw new NotFoundError("Class arm not found.");
  if (!arm.isActive) {
    throw new ValidationError("INACTIVE_CLASS_ARM", "Cannot enroll a student into an inactive class arm.");
  }
  return { termId: term.id, academicYearId: term.academicYearId, classArmId: input.classArmId!, classCode: arm.classLevel.code };
}

export type StudentBatchRow = Omit<CreateStudentInput, "enrollment" | "creationRequestId" | "confirmDuplicate">;
export type StudentPlacement = Awaited<ReturnType<typeof loadPlacement>>;

/**
 * The shared write behind POST /students/bulk and the reviewed intake's
 * confirm (docs/modules/student-intake-proposals.md). Runs inside the
 * caller's transaction, after the caller has checked numbers, room and
 * placement: one multi-row student INSERT, one audit row per student, and,
 * with a placement, one multi-row enrolment INSERT with its own audit rows.
 * `attribution` is merged into each audit row's PII-free metadata; it says
 * how the row was added, never who or what drafted it. Sends nothing: no
 * invitation, no notification. Returns rows in the order they were given.
 */
export async function insertStudentBatchInTx(
  db: Prisma.TransactionClient | PrismaClient,
  authCtx: AuthContext,
  students: StudentBatchRow[],
  numbers: string[],
  placement: StudentPlacement | null,
  reqCtx: RequestContext,
  attribution: { student: Record<string, string>; enrollment: Record<string, string> },
  // #629: per-row confirmed-duplicate counts, aligned with `students`.
  // Only the count lands in audit metadata.
  duplicateConfirmedCounts?: (number | undefined)[],
): Promise<{ student: StudentDto; enrollmentId: string | null }[]> {
  const now = new Date();
  const rows = await db.student.createManyAndReturn({
    data: students.map((s, index) => ({
      schoolId: authCtx.schoolId,
      admissionNumber: numbers[index]!,
      firstName: s.firstName,
      middleName: s.middleName ?? null,
      lastName: s.lastName,
      dateOfBirth: s.dateOfBirth ?? null,
      dateOfBirthUnknown: !s.dateOfBirth,
      gender: s.gender,
      photoUrl: s.photoUrl ?? null,
      address: s.address ?? null,
      phone: s.phone ?? null,
      email: s.email ?? null,
      religion: s.religion ?? null,
      stateOfOrigin: s.stateOfOrigin ?? null,
      nationality: s.nationality ?? "Nigerian",
      admittedAt: s.admittedAt ?? now,
      notes: s.notes ?? null,
    })),
    select: STUDENT_SELECT,
  });

  // One audit row per student, as the single add writes: the same action
  // and the same PII-free metadata, plus how it was added. The confirmed
  // count is keyed by admission number because RETURNING order is not
  // promised (see below).
  const confirmedByNumber = new Map<string, number>();
  numbers.forEach((n, index) => {
    const count = duplicateConfirmedCounts?.[index];
    if (count) confirmedByNumber.set(n, count);
  });
  await db.auditLog.createMany({
    data: rows.map((created) => ({
      schoolId: authCtx.schoolId,
      userId: authCtx.userId,
      action: AUDIT.create,
      entityType: "student",
      entityId: created.id,
      ipAddress: reqCtx.ipAddress,
      metadata: {
        admissionNumber: created.admissionNumber,
        gender: created.gender,
        ...attribution.student,
        ...(confirmedByNumber.has(created.admissionNumber)
          ? { duplicateConfirmed: confirmedByNumber.get(created.admissionNumber) }
          : {}),
      },
    })),
  });

  // #630: per-row guardian + health at admission (bulk). Only rows that
  // carry them do extra writes; all inside this transaction, so the batch
  // stays all-or-nothing. Rows are matched back by admission number.
  const inputByNumber = new Map(numbers.map((n, index) => [n, students[index]!]));
  for (const created of rows) {
    const row = inputByNumber.get(created.admissionNumber);
    if (row) await createAdmissionGuardianAndHealth(db, authCtx, created.id, row, reqCtx, "admission-bulk");
  }

  const enrollmentByStudent = new Map<string, string>();
  if (placement) {
    const enrollments = await db.enrollment.createManyAndReturn({
      data: rows.map((r) => ({
        schoolId: authCtx.schoolId,
        studentId: r.id,
        termId: placement.termId,
        academicYearId: placement.academicYearId,
        classArmId: placement.classArmId,
        status: "ENROLLED" as const,
      })),
      select: { id: true, studentId: true },
    });
    // As the single add audits a placement: its own event, per student.
    await db.auditLog.createMany({
      data: enrollments.map((e) => ({
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: "enrollment.create",
        entityType: "enrollment",
        entityId: e.id,
        ipAddress: reqCtx.ipAddress,
        metadata: {
          studentId: e.studentId,
          termId: placement.termId,
          classArmId: placement.classArmId,
          status: "ENROLLED",
          ...attribution.enrollment,
        },
      })),
    });
    for (const e of enrollments) enrollmentByStudent.set(e.studentId, e.id);
  }

  // RETURNING order is not promised; the admission number is unique in the
  // batch, so it puts the rows back in the order they were sent.
  const byNumber = new Map(rows.map((r) => [r.admissionNumber, r]));
  return numbers.map((n) => {
    const row = byNumber.get(n)!;
    return { student: toStudentDto(row), enrollmentId: enrollmentByStudent.get(row.id) ?? null };
  });
}

// ----------------------------------------------------------------------
// #630 — guardian + health captured at admission.
//
// Runs inside the caller's tenant transaction. The guardian is matched to
// an existing guardian in the same school by phone + name (so siblings
// share one guardian record) or created, then linked as primary unless
// told otherwise. Health goes to health_profiles (owner/admin/health
// officer only), never onto the student row. Audit metadata carries ids
// and field NAMES only — no guardian contact details, no health values.
// ----------------------------------------------------------------------
export async function createAdmissionGuardianAndHealth(
  db: Prisma.TransactionClient | PrismaClient,
  authCtx: Pick<AuthContext, "schoolId" | "userId">,
  studentId: string,
  input: Pick<CreateStudentInput, "guardian" | "health">,
  reqCtx: RequestContext,
  via: string,
): Promise<void> {
  if (input.guardian) {
    const g = input.guardian;
    const existing = await db.guardian.findFirst({
      where: {
        schoolId: authCtx.schoolId,
        phone: g.phone,
        firstName: { equals: g.firstName, mode: "insensitive" },
        lastName: { equals: g.lastName, mode: "insensitive" },
      },
      select: { id: true },
    });
    const guardianId =
      existing?.id ??
      (
        await db.guardian.create({
          data: {
            schoolId: authCtx.schoolId,
            firstName: g.firstName,
            lastName: g.lastName,
            relationship: g.relationship,
            phone: g.phone,
            email: g.email ?? null,
            occupation: g.occupation ?? null,
            employer: g.employer ?? null,
            address: g.address ?? null,
            notes: g.notes ?? null,
          },
          select: { id: true },
        })
      ).id;
    if (!existing) {
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "guardian.create",
          entityType: "guardian",
          entityId: guardianId,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId, via },
        },
      });
    }
    await db.studentGuardian.create({
      data: {
        schoolId: authCtx.schoolId,
        studentId,
        guardianId,
        isPrimary: g.isPrimary ?? true,
      },
    });
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: "guardian.link",
        entityType: "student_guardian",
        entityId: studentId,
        ipAddress: reqCtx.ipAddress,
        metadata: { studentId, guardianId, via },
      },
    });
  }

  if (hasAdmissionHealth(input.health)) {
    const health = input.health!;
    const data: Record<string, string | null> = {};
    for (const field of HEALTH_PROFILE_FIELDS) {
      const value = health[field];
      if (value !== undefined && value !== null && value !== "") data[field] = value;
    }
    const consentStatus = health.consentStatus ?? "NOT_ASKED";
    await db.healthProfile.create({
      data: {
        schoolId: authCtx.schoolId,
        studentId,
        ...data,
        consentStatus,
        consentRecordedAt: consentStatus === "NOT_ASKED" ? null : new Date(),
        consentRecordedBy: consentStatus === "NOT_ASKED" ? null : authCtx.userId,
        updatedBy: authCtx.userId,
      },
    });
    await db.auditLog.create({
      data: {
        schoolId: authCtx.schoolId,
        userId: authCtx.userId,
        action: "health.update",
        entityType: "health_profile",
        entityId: studentId,
        ipAddress: reqCtx.ipAddress,
        // Field names only. Health values never enter the audit log.
        metadata: {
          studentId,
          changed: [...Object.keys(data), ...(health.consentStatus ? ["consentStatus"] : [])],
          via,
        },
      },
    });
  }
}
