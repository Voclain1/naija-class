import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  HEALTH_PROFILE_FIELDS,
  type CreateVaccinationInput,
  type HealthDocumentUrlDto,
  type HealthVaccinationDto,
  type HealthProfileDto,
  type HealthProfileFieldsDto,
  type HealthStudentListQuery,
  type HealthStudentListResponse,
  type UpdateHealthProfileInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { assertPrivateFile, PRIVATE_FILE_URL_TTL_SECONDS } from "../../common/storage/private-file.js";
import { StorageService } from "../../common/storage/storage.service.js";
import type { PrivateFileExt } from "../../common/storage/storage.types.js";

// Phase 9 / CP3.1 + #630 — health profiles.
//
//   - owner, admin and the Health officer read and keep the whole profile;
//   - nobody else: not teachers, deputies, counsellor, principal (unless
//     they also hold owner/admin/health_officer), not guardians/portal.
//     The service role-checks every method (RECORD_ROLES) on top of the
//     controller's permission gate — two independent gates.
//
// Every read and write is audited, including the student list (count only),
// and health text never goes into the audit log: field NAMES, ids and
// counts only. No AI, exports, report cards, search or analytics.

const AUDIT = {
  read: "health.read",
  update: "health.update",
  listRead: "health.list.read",
  vaccinationCreate: "health.vaccination.create",
  vaccinationWithdraw: "health.vaccination.withdraw",
  documentUpload: "health.document.upload",
  documentRead: "health.document.read",
} as const;

const RECORD_ROLES = ["owner", "admin", "health_officer"];

type Db = Parameters<Parameters<typeof withTenant>[1]>[0];

interface RequestContext {
  ipAddress: string | null;
}

const fullName = (s: { firstName: string; lastName: string }): string => `${s.firstName} ${s.lastName}`;

const EMPTY_FIELDS: HealthProfileFieldsDto = {
  allergies: null,
  conditions: null,
  medication: null,
  gpClinic: null,
  emergencyNotes: null,
  bloodGroup: null,
  emergencyContactName: null,
  emergencyContactPhone: null,
  emergencyContactRelationship: null,
  doctorNotes: null,
  teacherNote: null,
  consentStatus: "NOT_ASKED",
  consentRecordedAt: null,
};

function fieldsOf(
  row: (Omit<HealthProfileFieldsDto, "consentStatus"> & { consentStatus: string }) | null,
): HealthProfileFieldsDto {
  if (!row) return { ...EMPTY_FIELDS };
  return {
    allergies: row.allergies,
    conditions: row.conditions,
    medication: row.medication,
    gpClinic: row.gpClinic,
    emergencyNotes: row.emergencyNotes,
    bloodGroup: row.bloodGroup,
    emergencyContactName: row.emergencyContactName,
    emergencyContactPhone: row.emergencyContactPhone,
    emergencyContactRelationship: row.emergencyContactRelationship,
    doctorNotes: row.doctorNotes,
    teacherNote: row.teacherNote,
    consentStatus: (row.consentStatus as HealthProfileFieldsDto["consentStatus"]) ?? "NOT_ASKED",
    consentRecordedAt: row.consentRecordedAt ?? null,
  };
}

const docType = (ext: string | null): "image" | "pdf" | null => (ext === null ? null : ext === "pdf" ? "pdf" : "image");
const asIsoDate = (value: Date): string => value.toISOString().slice(0, 10);

@Injectable()
export class HealthService {
  constructor(private readonly storage: StorageService) {}

  // =========================================================================
  // GET /health/students — the Health page's list: names and flags only
  // =========================================================================
  async listStudents(authCtx: AuthContext, query: HealthStudentListQuery, reqCtx: RequestContext = { ipAddress: null }): Promise<HealthStudentListResponse> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const term = await db.term.findFirst({ where: { isCurrent: true }, select: { id: true } });
      const arms = await db.classArm.findMany({
        where: { isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      });
      const q = query.q?.trim();
      const students = await db.student.findMany({
        where: {
          status: "ACTIVE",
          ...(q
            ? {
                OR: [
                  { firstName: { contains: q, mode: "insensitive" } },
                  { lastName: { contains: q, mode: "insensitive" } },
                  { admissionNumber: { contains: q, mode: "insensitive" } },
                ],
              }
            : {}),
          ...(query.armId
            ? { enrollments: { some: { classArmId: query.armId, status: "ENROLLED", ...(term ? { termId: term.id } : {}) } } }
            : {}),
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          admissionNumber: true,
          healthProfile: { select: { teacherNote: true } },
          enrollments: {
            where: { status: "ENROLLED", ...(term ? { termId: term.id } : {}) },
            select: { classArm: { select: { name: true } } },
            take: 1,
          },
        },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
        take: 100,
      });
      // Every read is audited (#630): count and ids of the filter only.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.listRead,
          entityType: "health_profile",
          entityId: query.armId ?? authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata: { count: students.length, armId: query.armId ?? null, searched: !!q },
        },
      });
      return {
        data: students.map((s) => ({
          studentId: s.id,
          name: fullName(s),
          admissionNumber: s.admissionNumber,
          className: s.enrollments[0]?.classArm.name ?? null,
          hasProfile: s.healthProfile !== null,
          hasTeacherNote: !!s.healthProfile?.teacherNote,
        })),
        arms: [...arms].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })),
      };
    });
  }

  // =========================================================================
  // GET /health/students/:id — the whole profile, audited
  // =========================================================================
  async getProfile(authCtx: AuthContext, studentId: string, reqCtx: RequestContext): Promise<HealthProfileDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const dto = await this.readProfile(db, studentId);
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.read,
          entityType: "health_profile",
          entityId: studentId,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId, recorded: dto.updatedAt !== null },
        },
      });
      return dto;
    });
  }

  // =========================================================================
  // PUT /health/students/:id — create or change the profile
  // =========================================================================
  async updateProfile(
    authCtx: AuthContext,
    studentId: string,
    input: UpdateHealthProfileInput,
    reqCtx: RequestContext,
  ): Promise<HealthProfileDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findUnique({ where: { id: studentId }, select: { id: true } });
      if (!student) throw new NotFoundError("That student could not be found.");
      const existing = await db.healthProfile.findUnique({ where: { studentId } });

      // Only the fields actually sent change; undefined leaves one alone.
      const data: Partial<Record<(typeof HEALTH_PROFILE_FIELDS)[number], string | null>> = {};
      for (const field of HEALTH_PROFILE_FIELDS) {
        const value = (input as Record<string, string | null | undefined>)[field];
        if (value === undefined) continue;
        const next = value === "" ? null : value;
        if ((existing?.[field] ?? null) !== next) data[field] = next;
      }
      const consentChanged =
        input.consentStatus !== undefined && input.consentStatus !== (existing?.consentStatus ?? "NOT_ASKED");
      const changed = [...Object.keys(data), ...(consentChanged ? ["consentStatus"] : [])];
      const consentData = consentChanged
        ? {
            consentStatus: input.consentStatus!,
            consentRecordedAt: input.consentStatus === "NOT_ASKED" ? null : new Date(),
            consentRecordedBy: input.consentStatus === "NOT_ASKED" ? null : authCtx.userId,
          }
        : {};

      if (changed.length > 0 || !existing) {
        await db.healthProfile.upsert({
          where: { studentId },
          create: { schoolId: authCtx.schoolId, studentId, ...data, ...consentData, updatedBy: authCtx.userId },
          update: { ...data, ...consentData, updatedBy: authCtx.userId },
        });
        // Field NAMES only. The text is special-category health data and has
        // no business in a second place with a different retention.
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: AUDIT.update,
            entityType: "health_profile",
            entityId: studentId,
            ipAddress: reqCtx.ipAddress,
            metadata: { studentId, changed },
          },
        });
      }
      return this.readProfile(db, studentId);
    });
  }

  // =========================================================================
  // Phase 9 / CP3.2 — vaccinations and their documents (F1)
  // =========================================================================

  /** POST /health/students/:id/vaccinations */
  async createVaccination(
    authCtx: AuthContext,
    studentId: string,
    input: CreateVaccinationInput,
    reqCtx: RequestContext,
  ): Promise<HealthProfileDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findUnique({ where: { id: studentId }, select: { id: true } });
      if (!student) throw new NotFoundError("That student could not be found.");
      const created = await db.healthVaccination.create({
        data: {
          schoolId: authCtx.schoolId,
          studentId,
          name: input.name,
          givenOn: new Date(`${input.givenOn}T00:00:00.000Z`),
          recordedBy: authCtx.userId,
        },
        select: { id: true },
      });
      // The vaccine's name is health data too: it stays out of the audit log.
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.vaccinationCreate,
          entityType: "health_vaccination",
          entityId: created.id,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId, givenOn: input.givenOn },
        },
      });
      return this.readProfile(db, studentId);
    });
  }

  /** POST /health/vaccinations/:id/withdraw — kept, marked withdrawn. */
  async withdrawVaccination(authCtx: AuthContext, id: string, reqCtx: RequestContext): Promise<HealthProfileDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.healthVaccination.findUnique({ where: { id } });
      if (!row) throw new NotFoundError("That vaccination could not be found.");
      if (row.withdrawnAt) throw new ConflictError("VACCINATION_ALREADY_WITHDRAWN", "That vaccination was already withdrawn.");
      await db.healthVaccination.update({ where: { id }, data: { withdrawnAt: new Date(), withdrawnBy: authCtx.userId } });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.vaccinationWithdraw,
          entityType: "health_vaccination",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId: row.studentId },
        },
      });
      return this.readProfile(db, row.studentId);
    });
  }

  /**
   * POST /health/vaccinations/:id/document — attach or replace the document.
   * Its type is read from the file's bytes (F1). A replacement of a different
   * type deletes the old object, since the key carries the extension.
   */
  async uploadDocument(
    authCtx: AuthContext,
    id: string,
    file: { buffer: Buffer },
    reqCtx: RequestContext,
  ): Promise<HealthProfileDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    const kind = assertPrivateFile(file.buffer);
    const row = await withTenant(authCtx.schoolId, (db) => db.healthVaccination.findUnique({ where: { id } }));
    if (!row) throw new NotFoundError("That vaccination could not be found.");
    if (row.withdrawnAt) throw new ConflictError("VACCINATION_WITHDRAWN", "That vaccination was withdrawn.");

    await this.storage.put(authCtx.schoolId, { kind: "health-document", documentId: id, ext: kind.ext }, file.buffer, kind.mime);
    const profile = await withTenant(authCtx.schoolId, async (db) => {
      await db.healthVaccination.update({ where: { id }, data: { documentExt: kind.ext, documentSize: file.buffer.length } });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.documentUpload,
          entityType: "health_vaccination",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId: row.studentId, type: kind.ext, size: file.buffer.length, replaced: row.documentExt !== null },
        },
      });
      return this.readProfile(db, row.studentId);
    });
    // Only now that the row points at the new file: deleting first would leave
    // a dead link if the update failed.
    if (row.documentExt && row.documentExt !== kind.ext) {
      await this.storage.delete(authCtx.schoolId, {
        kind: "health-document",
        documentId: id,
        ext: row.documentExt as PrivateFileExt,
      });
    }
    return profile;
  }

  /** GET /health/vaccinations/:id/document — a five-minute link, audited. */
  async documentUrl(authCtx: AuthContext, id: string, reqCtx: RequestContext): Promise<HealthDocumentUrlDto> {
    await assertUserActiveAndHasOneOf(authCtx, RECORD_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.healthVaccination.findUnique({ where: { id } });
      if (!row || !row.documentExt) throw new NotFoundError("There is no document for that vaccination.");
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.documentRead,
          entityType: "health_vaccination",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { studentId: row.studentId },
        },
      });
      return { url: await this.signDocument(authCtx.schoolId, id, row.documentExt) };
    });
  }

  private signDocument(schoolId: string, id: string, ext: string): Promise<string> {
    return this.storage.signUrl(
      schoolId,
      { kind: "health-document", documentId: id, ext: ext as PrivateFileExt },
      PRIVATE_FILE_URL_TTL_SECONDS,
    );
  }

  // =========================================================================

  private async readProfile(db: Db, studentId: string): Promise<HealthProfileDto> {
    const student = await db.student.findUnique({
      where: { id: studentId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        admissionNumber: true,
        healthProfile: true,
        enrollments: {
          where: { status: "ENROLLED" },
          orderBy: { createdAt: "desc" },
          select: { classArm: { select: { name: true } } },
          take: 1,
        },
      },
    });
    if (!student) throw new NotFoundError("That student could not be found.");
    const profile = student.healthProfile;
    const editor = profile?.updatedBy
      ? await db.user.findUnique({ where: { id: profile.updatedBy }, select: { firstName: true, lastName: true } })
      : null;
    const vaccinations = await db.healthVaccination.findMany({
      where: { studentId },
      orderBy: [{ givenOn: "desc" }, { createdAt: "desc" }],
    });
    const recorders = await db.user.findMany({
      where: { id: { in: [...new Set(vaccinations.map((v) => v.recordedBy))] } },
      select: { id: true, firstName: true, lastName: true },
    });
    const recorder = new Map(recorders.map((u) => [u.id, fullName(u)]));
    return {
      vaccinations: vaccinations.map(
        (v): HealthVaccinationDto => ({
          id: v.id,
          name: v.name,
          givenOn: asIsoDate(v.givenOn),
          documentType: docType(v.documentExt),
          recordedByName: recorder.get(v.recordedBy) ?? null,
          withdrawnAt: v.withdrawnAt,
        }),
      ),
      studentId: student.id,
      studentName: fullName(student),
      admissionNumber: student.admissionNumber,
      className: student.enrollments[0]?.classArm.name ?? null,
      ...fieldsOf(profile),
      updatedByName: editor ? fullName(editor) : null,
      updatedAt: profile?.updatedAt ?? null,
    };
  }

}
