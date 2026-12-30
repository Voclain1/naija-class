import type { PrismaClient } from "@school-kit/db";
import type { StudentImportRow } from "@school-kit/types";

import { BaseError } from "@school-kit/types";

import { assignAdmissionNumbers, loadNumbering } from "../../students/admission-numbers";
import { resolveEnrollmentTerm } from "../../../common/academic/current-term";
import { ensureDefaultArm, resolveClassInput } from "../../../common/academic/default-arm";
import { CommitRowError } from "./commit-guardians.row";

// Per-row commit for STUDENTS. The outer commit.handler.ts loop wraps this
// in its own withTenant() tx so a P2002 (race-condition admission_number
// collision) only rolls back THIS row.
//
// students has one unique-per-school constraint: (school_id,
// admission_number). Any P2002 from the student create is unambiguously an
// admission-number race that re-validate missed in the millisecond gap
// before this row was reached. The outer loop catches generically and
// routes to describeCommitFailure, which surfaces the canonical
// "Could not commit: admission number already exists in roster (race)."
// message.
//
// ---- Enrollment (2026-08-09; auto-enrol 2026-12-30) --------------------
// When the row carries a class, this also creates the student's Enrollment
// for the job's target term (the current term when none was chosen) — in
// the SAME transaction, deliberately.
// See docs/modules/student-import-enrollment.md D6.
//
// A row is all-or-nothing. If the enrollment fails, the student is rolled
// back too. The alternative (student committed, enrollment failed) produces
// exactly the orphaned-student state this whole feature exists to
// eliminate: a student who exists but appears on no class roster, and is
// therefore invisible to attendance, the gradebook, invoicing and report
// cards.
//
// The arm is RE-RESOLVED here rather than trusted from validate: an arm can
// be renamed or deactivated in the gap between the two passes, the same
// class of race this file already documents for admission numbers. The
// ambiguity rule is identical to the validate engine's (D1) — ClassArm.name
// has no uniqueness constraint, so >1 match is an error, never a guess.
// ---- Extraction provenance (2026-08-20) --------------------------------
// `aiExtracted` marks rows whose values came from a camera-captured register
// transcribed by the model (Smart Student Import) rather than from a CSV or
// a typed form. Defaulted to false so every existing caller — the CSV commit
// handler and its specs — is unchanged.
//
// It is NOT a trust marker: a scanned row reaching this function has already
// been read, corrected and explicitly confirmed by an admin (D4), so it is
// exactly as authoritative as a CSV row. It exists so that a systematic
// extraction defect found later has an identifiable population. See the
// column's own comment in schema.prisma.
export async function commitStudentRow(
  row: StudentImportRow,
  schoolId: string,
  db: PrismaClient,
  enrollment?: { termId: string; academicYearId: string },
  aiExtracted = false,
  // Numbers typed elsewhere in the same file or page: a blank row committed
  // before them must not take one (admission-numbers.md slice 2).
  typedInBatch: ReadonlySet<string> = new Set(),
): Promise<void> {
  // The arm first: a blank admission number numbered per class needs its code.
  const arm = row.classArm === undefined ? null : await resolveArm(db, schoolId, row.classArm);

  // A blank number is SchoolKit's to give (docs/modules/admission-numbers.md
  // slice 2), in this row's own transaction like the single add.
  let admissionNumber = row.admissionNumber;
  if (admissionNumber === undefined) {
    const numbering = await loadNumbering(db, schoolId);
    if (!numbering) {
      throw new CommitRowError("admissionNumber", "Admission number required: this school types its numbers.");
    }
    try {
      [admissionNumber] = await assignAdmissionNumbers(db, schoolId, numbering, [{ classCode: arm?.code }], {
        taken: new Set(typedInBatch),
      });
    } catch (e) {
      if (e instanceof BaseError) throw new CommitRowError("admissionNumber", e.message);
      throw e;
    }
  }

  const created = await db.student.create({
    data: {
      schoolId,
      admissionNumber: admissionNumber!,
      firstName: row.firstName,
      middleName: row.middleName ?? null,
      lastName: row.lastName,
      // No guardian is created here and none is required: a name+class+
      // gender row commits with an unknown DOB and no guardian, and parent
      // completion fills both in later (docs/modules/parent-completion.md).
      dateOfBirth: row.dateOfBirth ?? null,
      dateOfBirthUnknown: row.dateOfBirth === undefined,
      gender: row.gender,
      phone: row.phone ?? null,
      email: row.email ?? null,
      address: row.address ?? null,
      photoUrl: row.photoUrl ?? null,
      religion: row.religion ?? null,
      stateOfOrigin: row.stateOfOrigin ?? null,
      aiExtracted,
    },
    select: { id: true },
  });

  // A blood group goes into the child's health profile (Phase 9 / CP3.1,
  // docs/modules/phase-9.md §10 CP3-D4), not onto the student row.
  if (row.bloodGroup) {
    await db.healthProfile.create({
      data: { schoolId, studentId: created.id, bloodGroup: row.bloodGroup },
    });
  }

  // No class on this row → roster-only student, deliberately (a school
  // mid-admission holds unplaced students).
  if (arm === null) {
    return;
  }
  // A class WAS named but there is no term to enrol into (no explicit
  // target and no current term). Fail the row loudly and roll the student
  // back with it — silently creating a roster-only student here is exactly
  // the empty-classes dead end auto-enrol exists to remove.
  // Callers normally resolve the target once for the whole batch; resolve
  // here too so a direct row commit still auto-enrols into the current term.
  if (enrollment === undefined) {
    const current = await resolveEnrollmentTerm(db, schoolId);
    if (current) enrollment = { termId: current.id, academicYearId: current.academicYearId };
  }
  if (enrollment === undefined) {
    throw new CommitRowError(
      "classArm",
      "No current term is set, so this student cannot be put in their class yet. Set the current term under Settings → Academic, then import again.",
    );
  }

  // academicYearId is derived server-side from the chosen term by the
  // caller, never accepted from input — the two columns MUST stay
  // consistent (see Enrollment's schema comment), and EnrollmentsService.
  // bulkCreate resolves it the same way.
  await db.enrollment.create({
    data: {
      schoolId,
      studentId: created.id,
      termId: enrollment.termId,
      academicYearId: enrollment.academicYearId,
      classArmId: arm.id,
      status: "ENROLLED",
    },
  });
}

// Re-resolved at commit rather than trusted from validate (see the header).
// A level name resolves to its default arm, created here if the level has
// none yet — arms are optional extras, never a prerequisite for import.
async function resolveArm(
  db: PrismaClient,
  schoolId: string,
  name: string,
): Promise<{ id: string; code: string }> {
  const [levels, arms] = await Promise.all([
    db.classLevel.findMany({ select: { id: true, name: true, code: true, isActive: true } }),
    db.classArm.findMany({
      select: { id: true, name: true, code: true, isActive: true, classLevelId: true },
    }),
  ]);
  const resolved = resolveClassInput(levels, arms, name);
  if (resolved.kind === "error") throw new CommitRowError("classArm", resolved.message);
  if (resolved.kind === "create-default") return ensureDefaultArm(db, schoolId, resolved.level);
  return { id: resolved.armId, code: resolved.levelCode };
}
