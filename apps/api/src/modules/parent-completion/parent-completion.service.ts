import * as crypto from "node:crypto";

import { Injectable } from "@nestjs/common";

import { Prisma, withGuardian, withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  type ClassCompletenessDto,
  type ParentCompletenessQuery,
  type CreateClaimLinkInput,
  type ListCompletionRequestsQuery,
  type ParentCompletionCompletenessResponse,
  type ParentCompletionFields,
  type ParentCompletionRequestDto,
  type ParentCompletionRequestListResponse,
  type PublicClaimDto,
  type ReviewCompletionRequestInput,
  type StudentClaimLinkDto,
  type StudentClaimLinkStatusDto,
  type SubmitClaimInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import type { GuardianAuthContext } from "../../common/auth/guardian-auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { portalBaseUrl } from "../../common/portal-url";

// Parent completion (2026-12-27, docs/modules/parent-completion.md).
//
// A child imported with only name+class+gender has no guardian and an
// unknown date of birth. Parents complete the record by PROPOSING values —
// through a per-student claim link (no account yet) or the portal (already
// linked guardian) — and an owner/admin approves from the queue. Nothing a
// parent submits touches the student/guardian rows before approval, and
// class placement is admin-only: it is not a proposable field at all.
//
// Claim token: `skc_<schoolId>_<256-bit base64url>`, only the SHA-256 hash
// stored. The school id prefix is not a secret; it lets the public claim
// endpoints pick the tenant and run under ordinary withTenant/RLS, so this
// feature adds no SECURITY DEFINER function. A token with a forged school
// prefix simply finds no link under that tenant's RLS.

const CLAIM_TOKEN_PREFIX = "skc_";
const DEFAULT_CLAIM_TTL_DAYS = 30;
const ADMIN_ROLES = ["owner", "admin"] as const;

interface RequestContext {
  ipAddress: string | null;
}

type TenantDb = Pick<PrismaClient, "auditLog">;

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function parseClaimToken(raw: string): { schoolId: string } | null {
  if (!raw.startsWith(CLAIM_TOKEN_PREFIX)) return null;
  const rest = raw.slice(CLAIM_TOKEN_PREFIX.length);
  const sep = rest.indexOf("_");
  if (sep <= 0) return null;
  const schoolId = rest.slice(0, sep);
  const secret = rest.slice(sep + 1);
  // School ids are UUIDs; the secret is 32 random bytes, base64url.
  if (!/^[0-9a-f-]{36}$/i.test(schoolId) || secret.length < 40) return null;
  return { schoolId };
}

function proposedFieldNames(fields: ParentCompletionFields): string[] {
  return Object.keys(fields).filter(
    (key) => fields[key as keyof ParentCompletionFields] !== undefined,
  );
}

function toProposedData(fields: ParentCompletionFields) {
  return {
    proposedDateOfBirth: fields.dateOfBirth
      ? new Date(`${fields.dateOfBirth}T00:00:00.000Z`)
      : null,
    proposedGuardianFirstName: fields.guardianFirstName ?? null,
    proposedGuardianLastName: fields.guardianLastName ?? null,
    proposedRelationship: fields.relationship ?? null,
    proposedGuardianPhone: fields.guardianPhone ?? null,
    proposedGuardianEmail: fields.guardianEmail?.trim().toLowerCase() ?? null,
  };
}

const REQUEST_SELECT = {
  id: true,
  studentId: true,
  guardianId: true,
  claimLinkId: true,
  source: true,
  status: true,
  proposedDateOfBirth: true,
  proposedGuardianFirstName: true,
  proposedGuardianLastName: true,
  proposedRelationship: true,
  proposedGuardianPhone: true,
  proposedGuardianEmail: true,
  reviewedBy: true,
  reviewedAt: true,
  reviewNote: true,
  createdAt: true,
  student: {
    select: {
      firstName: true,
      lastName: true,
      admissionNumber: true,
      dateOfBirth: true,
      dateOfBirthUnknown: true,
      guardians: {
        select: {
          isPrimary: true,
          guardian: {
            select: { id: true, firstName: true, lastName: true, relationship: true, phone: true, email: true },
          },
        },
      },
      enrollments: {
        where: { term: { isCurrent: true }, status: "ENROLLED" as const },
        select: { classArmId: true, classArm: { select: { name: true } } },
        take: 1,
      },
    },
  },
  guardian: {
    select: { id: true, firstName: true, lastName: true, relationship: true, phone: true, email: true },
  },
} satisfies Prisma.ParentCompletionRequestSelect;

type RequestRow = Prisma.ParentCompletionRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

function toRequestDto(row: RequestRow): ParentCompletionRequestDto {
  const linked =
    row.guardian ??
    row.student.guardians.find((g) => g.isPrimary)?.guardian ??
    row.student.guardians[0]?.guardian ??
    null;
  const enrollment = row.student.enrollments[0] ?? null;
  return {
    context: "PARENT",
    id: row.id,
    studentId: row.studentId,
    studentFirstName: row.student.firstName,
    studentLastName: row.student.lastName,
    admissionNumber: row.student.admissionNumber,
    classArmId: enrollment?.classArmId ?? null,
    classArmName: enrollment?.classArm.name ?? null,
    guardianId: row.guardianId,
    source: row.source,
    status: row.status,
    proposed: {
      dateOfBirth: row.proposedDateOfBirth
        ? row.proposedDateOfBirth.toISOString().slice(0, 10)
        : null,
      guardianFirstName: row.proposedGuardianFirstName,
      guardianLastName: row.proposedGuardianLastName,
      relationship: row.proposedRelationship,
      guardianPhone: row.proposedGuardianPhone,
      guardianEmail: row.proposedGuardianEmail,
    },
    current: {
      dateOfBirth: row.student.dateOfBirth
        ? row.student.dateOfBirth.toISOString().slice(0, 10)
        : null,
      dateOfBirthUnknown: row.student.dateOfBirthUnknown,
      guardianFirstName: linked?.firstName ?? null,
      guardianLastName: linked?.lastName ?? null,
      relationship: linked?.relationship ?? null,
      guardianPhone: linked?.phone ?? null,
      guardianEmail: linked?.email ?? null,
    },
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt,
    reviewNote: row.reviewNote,
    createdAt: row.createdAt,
  };
}

async function audit(
  db: TenantDb,
  schoolId: string,
  userId: string | null,
  action: string,
  entityType: string,
  entityId: string,
  ipAddress: string | null,
  metadata: Prisma.InputJsonValue,
): Promise<void> {
  await db.auditLog.create({
    data: { schoolId, userId, action, entityType, entityId, ipAddress, metadata },
  });
}

@Injectable()
export class ParentCompletionService {
  // ---------------------------------------------------------------------
  // Admin: claim links
  // ---------------------------------------------------------------------

  async createClaimLink(
    authCtx: AuthContext,
    studentId: string,
    input: CreateClaimLinkInput,
    reqCtx: RequestContext,
  ): Promise<StudentClaimLinkDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rawToken = `${CLAIM_TOKEN_PREFIX}${authCtx.schoolId}_${crypto.randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(
      Date.now() + (input.expiresInDays ?? DEFAULT_CLAIM_TTL_DAYS) * 24 * 60 * 60 * 1000,
    );
    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findFirst({
        where: { id: studentId, schoolId: authCtx.schoolId },
        select: { id: true },
      });
      if (!student) throw new NotFoundError("Student not found.");
      // One live link per child: issuing a new one revokes the old, so a
      // forwarded screenshot of an earlier link stops working (the same
      // rule guardian invitation resends follow).
      await db.studentClaimLink.updateMany({
        where: { studentId, revokedAt: null, consumedAt: null },
        data: { revokedAt: new Date() },
      });
      const link = await db.studentClaimLink.create({
        data: {
          schoolId: authCtx.schoolId,
          studentId,
          tokenHash: hashToken(rawToken),
          createdBy: authCtx.userId,
          expiresAt,
        },
        select: { id: true, studentId: true, expiresAt: true, createdAt: true },
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-completion.claim-link.create",
        "student_claim_link", link.id, reqCtx.ipAddress, { studentId, context: "STAFF" });
      return {
        ...link,
        claimUrl: `${portalBaseUrl()}/claim/${rawToken}`,
      };
    });
  }

  async listClaimLinks(
    authCtx: AuthContext,
    studentId: string,
  ): Promise<{ data: StudentClaimLinkStatusDto[] }> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const links = await db.studentClaimLink.findMany({
        where: { studentId },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true, studentId: true, expiresAt: true,
          revokedAt: true, consumedAt: true, createdAt: true,
        },
      });
      const now = new Date();
      return {
        data: links.map((link) => ({
          ...link,
          isLive: !link.revokedAt && !link.consumedAt && link.expiresAt > now,
        })),
      };
    });
  }

  async revokeClaimLink(
    authCtx: AuthContext,
    linkId: string,
    reqCtx: RequestContext,
  ): Promise<StudentClaimLinkStatusDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const link = await db.studentClaimLink.findFirst({
        where: { id: linkId },
        select: {
          id: true, studentId: true, expiresAt: true,
          revokedAt: true, consumedAt: true, createdAt: true,
        },
      });
      if (!link) throw new NotFoundError("Claim link not found.");
      if (!link.revokedAt && !link.consumedAt) {
        await db.studentClaimLink.update({
          where: { id: linkId },
          data: { revokedAt: new Date() },
        });
        link.revokedAt = new Date();
        await audit(db, authCtx.schoolId, authCtx.userId, "parent-completion.claim-link.revoke",
          "student_claim_link", link.id, reqCtx.ipAddress, { studentId: link.studentId, context: "STAFF" });
      }
      return { ...link, isLive: false };
    });
  }

  // ---------------------------------------------------------------------
  // Public: claim link
  // ---------------------------------------------------------------------

  private async resolveClaimLink(rawToken: string) {
    const parsed = parseClaimToken(rawToken);
    if (!parsed) throw new NotFoundError("This claim link is not valid.");
    return withTenant(parsed.schoolId, async (db) => {
      const link = await db.studentClaimLink.findFirst({
        where: { tokenHash: hashToken(rawToken) },
        select: {
          id: true, schoolId: true, studentId: true,
          expiresAt: true, revokedAt: true, consumedAt: true,
        },
      });
      if (!link || link.revokedAt) throw new NotFoundError("This claim link is not valid.");
      if (link.consumedAt) {
        throw new GoneError("CLAIM_LINK_ALREADY_USED", "This claim link has already been used. Ask the school for a new one if you still need to update details.");
      }
      if (link.expiresAt <= new Date()) {
        throw new GoneError("CLAIM_LINK_EXPIRED", "This claim link has expired. Ask the school for a new one.");
      }
      return link;
    });
  }

  async getClaim(rawToken: string): Promise<PublicClaimDto> {
    const link = await this.resolveClaimLink(rawToken);
    return withTenant(link.schoolId, async (db) => {
      const [school, student] = await Promise.all([
        db.school.findUnique({ where: { id: link.schoolId }, select: { name: true } }),
        db.student.findFirst({
          where: { id: link.studentId },
          select: {
            firstName: true, lastName: true, dateOfBirthUnknown: true,
            enrollments: {
              where: { term: { isCurrent: true }, status: "ENROLLED" },
              select: { classArm: { select: { name: true } } },
              take: 1,
            },
          },
        }),
      ]);
      if (!student) throw new NotFoundError("This claim link is not valid.");
      return {
        context: "PARENT",
        schoolName: school?.name ?? "",
        studentFirstName: student.firstName,
        studentLastName: student.lastName,
        classArmName: student.enrollments[0]?.classArm.name ?? null,
        needsDateOfBirth: student.dateOfBirthUnknown,
        expiresAt: link.expiresAt,
      };
    });
  }

  async submitClaim(
    rawToken: string,
    input: SubmitClaimInput,
    reqCtx: RequestContext,
  ): Promise<ParentCompletionRequestDto> {
    const link = await this.resolveClaimLink(rawToken);
    return withTenant(link.schoolId, async (db) => {
      const pending = await db.parentCompletionRequest.findFirst({
        where: { studentId: link.studentId, status: "PENDING", source: "CLAIM_LINK" },
        select: { id: true },
      });
      if (pending) {
        throw new ConflictError(
          "COMPLETION_REQUEST_PENDING",
          "Details for this child are already waiting for the school to review. You do not need to send them again.",
        );
      }
      let created;
      try {
        created = await db.parentCompletionRequest.create({
          data: {
            schoolId: link.schoolId,
            studentId: link.studentId,
            claimLinkId: link.id,
            source: "CLAIM_LINK",
            ...toProposedData(input),
          },
          select: REQUEST_SELECT,
        });
      } catch (e) {
        // The partial unique index is the race-proof backstop for the check above.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          throw new ConflictError(
            "COMPLETION_REQUEST_PENDING",
            "Details for this child are already waiting for the school to review. You do not need to send them again.",
          );
        }
        throw e;
      }
      await audit(db, link.schoolId, null, "parent-completion.request.submit",
        "parent_completion_request", created.id, reqCtx.ipAddress,
        { studentId: link.studentId, source: "CLAIM_LINK", context: "PARENT", fields: proposedFieldNames(input) });
      return toRequestDto(created);
    });
  }

  // ---------------------------------------------------------------------
  // Portal: signed-in guardian proposes for a linked child
  // ---------------------------------------------------------------------

  async submitPortalRequest(
    guardianCtx: GuardianAuthContext,
    studentId: string,
    input: ParentCompletionFields,
    reqCtx: RequestContext,
  ): Promise<ParentCompletionRequestDto> {
    return withTenant(guardianCtx.schoolId, (db) =>
      withGuardian(guardianCtx.guardianId, studentId, db, async (db2) => {
        const pending = await db2.parentCompletionRequest.findFirst({
          where: { studentId, guardianId: guardianCtx.guardianId, status: "PENDING" },
          select: { id: true },
        });
        if (pending) {
          throw new ConflictError(
            "COMPLETION_REQUEST_PENDING",
            "Your last update for this child is still waiting for the school to review.",
          );
        }
        const created = await db2.parentCompletionRequest.create({
          data: {
            schoolId: guardianCtx.schoolId,
            studentId,
            guardianId: guardianCtx.guardianId,
            source: "PORTAL",
            ...toProposedData(input),
          },
          select: REQUEST_SELECT,
        });
        await audit(db2, guardianCtx.schoolId, null, "parent-completion.request.submit",
          "parent_completion_request", created.id, reqCtx.ipAddress,
          { studentId, guardianId: guardianCtx.guardianId, source: "PORTAL", context: "PARENT", fields: proposedFieldNames(input) });
        return toRequestDto(created);
      }),
    );
  }

  async listPortalRequests(
    guardianCtx: GuardianAuthContext,
    studentId: string,
  ): Promise<{ data: ParentCompletionRequestDto[] }> {
    return withTenant(guardianCtx.schoolId, (db) =>
      withGuardian(guardianCtx.guardianId, studentId, db, async (db2) => {
        const rows = await db2.parentCompletionRequest.findMany({
          where: { studentId, guardianId: guardianCtx.guardianId },
          orderBy: { createdAt: "desc" },
          take: 20,
          select: REQUEST_SELECT,
        });
        return { data: rows.map(toRequestDto) };
      }),
    );
  }

  // ---------------------------------------------------------------------
  // Admin: approval queue
  // ---------------------------------------------------------------------

  async listRequests(
    authCtx: AuthContext,
    query: ListCompletionRequestsQuery,
  ): Promise<ParentCompletionRequestListResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const where: Prisma.ParentCompletionRequestWhereInput = {
        status: query.status,
        ...(query.classArmId
          ? {
              student: {
                enrollments: {
                  some: {
                    classArmId: query.classArmId,
                    status: "ENROLLED",
                    term: { isCurrent: true },
                  },
                },
              },
            }
          : {}),
      };
      const [rows, pendingCount] = await Promise.all([
        db.parentCompletionRequest.findMany({
          where,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: query.limit + 1,
          ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
          select: REQUEST_SELECT,
        }),
        db.parentCompletionRequest.count({ where: { status: "PENDING" } }),
      ]);
      const page = rows.slice(0, query.limit);
      return {
        data: page.map(toRequestDto),
        meta: {
          pendingCount,
          ...(rows.length > query.limit && page.length > 0
            ? { cursor: page[page.length - 1]!.id }
            : {}),
        },
      };
    });
  }

  async approveRequest(
    authCtx: AuthContext,
    requestId: string,
    input: ReviewCompletionRequestInput,
    reqCtx: RequestContext,
  ): Promise<ParentCompletionRequestDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const request = await db.parentCompletionRequest.findFirst({
        where: { id: requestId },
        select: REQUEST_SELECT,
      });
      if (!request) throw new NotFoundError("Completion request not found.");
      if (request.status !== "PENDING") {
        throw new ConflictError("COMPLETION_REQUEST_ALREADY_REVIEWED", "This request has already been reviewed.");
      }

      // Resolve the guardian this approval writes to BEFORE claiming the
      // request, so a refusal leaves it pending for the admin to sort out.
      let guardianId = request.guardianId;
      let guardianCreated = false;
      let guardianLinked = false;
      const email = request.proposedGuardianEmail;
      if (!guardianId && email) {
        // Sibling case: the same parent claiming a second child reuses the
        // guardian the first approval created, matched by email.
        const existing = await db.guardian.findFirst({
          where: { email: { equals: email, mode: "insensitive" } },
          select: { id: true },
        });
        if (existing) guardianId = existing.id;
      }
      if (guardianId && email) {
        const holder = await db.guardian.findFirst({
          where: { email: { equals: email, mode: "insensitive" }, id: { not: guardianId } },
          select: { id: true },
        });
        if (holder) {
          throw new ConflictError(
            "GUARDIAN_EMAIL_TAKEN",
            "Another guardian at this school already uses that email. Link that guardian to the child instead, or ask the parent for a different email.",
          );
        }
      }

      // Claim the request first (status flip guarded on PENDING) so two
      // admins approving at once cannot apply it twice.
      const claimed = await db.parentCompletionRequest.updateMany({
        where: { id: requestId, status: "PENDING" },
        data: {
          status: "APPROVED",
          reviewedBy: authCtx.userId,
          reviewedAt: new Date(),
          reviewNote: input.note ?? null,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictError("COMPLETION_REQUEST_ALREADY_REVIEWED", "This request has already been reviewed.");
      }

      if (!guardianId) {
        // Claim with no guardian on record. The claim schema required the
        // identity fields, so these are present; the fallbacks only guard
        // against a hand-edited row.
        const guardian = await db.guardian.create({
          data: {
            schoolId: authCtx.schoolId,
            firstName: request.proposedGuardianFirstName ?? "Guardian",
            lastName: request.proposedGuardianLastName ?? request.student.lastName,
            relationship: request.proposedRelationship ?? "GUARDIAN",
            phone: request.proposedGuardianPhone ?? "",
            email,
          },
          select: { id: true },
        });
        guardianId = guardian.id;
        guardianCreated = true;
      } else {
        const data: Prisma.GuardianUpdateInput = {};
        if (request.proposedGuardianFirstName) data.firstName = request.proposedGuardianFirstName;
        if (request.proposedGuardianLastName) data.lastName = request.proposedGuardianLastName;
        if (request.proposedRelationship) data.relationship = request.proposedRelationship;
        if (request.proposedGuardianPhone) data.phone = request.proposedGuardianPhone;
        if (email) data.email = email;
        if (Object.keys(data).length > 0) {
          await db.guardian.update({ where: { id: guardianId }, data });
        }
      }

      const link = await db.studentGuardian.findFirst({
        where: { studentId: request.studentId, guardianId },
        select: { id: true },
      });
      if (!link) {
        const primary = await db.studentGuardian.findFirst({
          where: { studentId: request.studentId, isPrimary: true },
          select: { id: true },
        });
        await db.studentGuardian.create({
          data: {
            schoolId: authCtx.schoolId,
            studentId: request.studentId,
            guardianId,
            isPrimary: !primary,
            canPickup: true,
          },
        });
        guardianLinked = true;
      }

      if (request.proposedDateOfBirth) {
        await db.student.update({
          where: { id: request.studentId },
          data: { dateOfBirth: request.proposedDateOfBirth, dateOfBirthUnknown: false },
        });
      }

      if (request.claimLinkId) {
        await db.studentClaimLink.updateMany({
          where: { id: request.claimLinkId, consumedAt: null },
          data: { consumedAt: new Date() },
        });
        // Any other live link for this child dies with the approval.
        await db.studentClaimLink.updateMany({
          where: { studentId: request.studentId, revokedAt: null, consumedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      const updated = await db.parentCompletionRequest.update({
        where: { id: requestId },
        data: { guardianId },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-completion.request.approve",
        "parent_completion_request", requestId, reqCtx.ipAddress,
        {
          studentId: request.studentId,
          guardianId,
          guardianCreated,
          guardianLinked,
          source: request.source,
          context: "STAFF",
        });
      return toRequestDto(updated);
    });
  }

  async rejectRequest(
    authCtx: AuthContext,
    requestId: string,
    input: ReviewCompletionRequestInput,
    reqCtx: RequestContext,
  ): Promise<ParentCompletionRequestDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const claimed = await db.parentCompletionRequest.updateMany({
        where: { id: requestId, status: "PENDING" },
        data: {
          status: "REJECTED",
          reviewedBy: authCtx.userId,
          reviewedAt: new Date(),
          reviewNote: input.note ?? null,
        },
      });
      if (claimed.count === 0) {
        const exists = await db.parentCompletionRequest.findFirst({
          where: { id: requestId },
          select: { id: true },
        });
        if (!exists) throw new NotFoundError("Completion request not found.");
        throw new ConflictError("COMPLETION_REQUEST_ALREADY_REVIEWED", "This request has already been reviewed.");
      }
      // A rejected claim does NOT consume the link: the parent can correct
      // and resubmit while it is still live.
      const updated = await db.parentCompletionRequest.findFirstOrThrow({
        where: { id: requestId },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-completion.request.reject",
        "parent_completion_request", requestId, reqCtx.ipAddress,
        { studentId: updated.studentId, source: updated.source, context: "STAFF" });
      return toRequestDto(updated);
    });
  }

  // ---------------------------------------------------------------------
  // Admin: completeness per class
  // ---------------------------------------------------------------------

  async completeness(
    authCtx: AuthContext,
    query: ParentCompletenessQuery,
  ): Promise<ParentCompletionCompletenessResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const term = query.termId
        ? await db.term.findFirst({ where: { id: query.termId }, select: { id: true, name: true } })
        : await db.term.findFirst({ where: { isCurrent: true }, select: { id: true, name: true } });
      if (query.termId && !term) throw new NotFoundError("Term not found.");

      const [arms, enrollments, activeStudents, pending] = await Promise.all([
        db.classArm.findMany({
          where: { isActive: true },
          select: { id: true, name: true, classLevel: { select: { name: true, orderIndex: true } } },
          orderBy: [{ classLevel: { orderIndex: "asc" } }, { name: "asc" }],
        }),
        term
          ? db.enrollment.findMany({
              where: { termId: term.id, status: "ENROLLED" },
              select: { studentId: true, classArmId: true },
            })
          : Promise.resolve([] as { studentId: string; classArmId: string }[]),
        db.student.findMany({
          where: { status: "ACTIVE" },
          select: {
            id: true,
            dateOfBirthUnknown: true,
            guardians: { select: { guardian: { select: { email: true } } } },
          },
        }),
        db.parentCompletionRequest.groupBy({
          by: ["studentId"],
          where: { status: "PENDING" },
          _count: { _all: true },
        }),
      ]);

      const armByStudent = new Map(enrollments.map((e) => [e.studentId, e.classArmId]));
      const pendingByStudent = new Map(pending.map((p) => [p.studentId, p._count._all]));

      type Bucket = Omit<ClassCompletenessDto, "percentComplete">;
      const blank = (classArmId: string | null, classArmName: string, classLevelName: string | null): Bucket => ({
        classArmId, classArmName, classLevelName,
        totalStudents: 0, missingDateOfBirth: 0, missingGuardian: 0,
        missingGuardianEmail: 0, pendingRequests: 0, completeStudents: 0,
      });
      const buckets = new Map<string, Bucket>();
      for (const arm of arms) buckets.set(arm.id, blank(arm.id, arm.name, arm.classLevel.name));
      const unplaced = blank(null, "Not placed in a class", null);

      for (const student of activeStudents) {
        const armId = armByStudent.get(student.id);
        const bucket = (armId ? buckets.get(armId) : undefined) ?? unplaced;
        bucket.totalStudents += 1;
        const hasGuardian = student.guardians.length > 0;
        const hasGuardianEmail = student.guardians.some((g) => g.guardian.email);
        if (student.dateOfBirthUnknown) bucket.missingDateOfBirth += 1;
        if (!hasGuardian) bucket.missingGuardian += 1;
        else if (!hasGuardianEmail) bucket.missingGuardianEmail += 1;
        if (!student.dateOfBirthUnknown && hasGuardian) bucket.completeStudents += 1;
        bucket.pendingRequests += pendingByStudent.get(student.id) ?? 0;
      }

      const finish = (bucket: Bucket): ClassCompletenessDto => ({
        ...bucket,
        percentComplete:
          bucket.totalStudents === 0
            ? 100
            : Math.round((bucket.completeStudents / bucket.totalStudents) * 1000) / 10,
      });
      const classes = [...buckets.values()].map(finish);
      if (unplaced.totalStudents > 0) classes.push(finish(unplaced));

      const totalsBucket = blank(null, "", null);
      for (const bucket of [...buckets.values(), unplaced]) {
        totalsBucket.totalStudents += bucket.totalStudents;
        totalsBucket.missingDateOfBirth += bucket.missingDateOfBirth;
        totalsBucket.missingGuardian += bucket.missingGuardian;
        totalsBucket.missingGuardianEmail += bucket.missingGuardianEmail;
        totalsBucket.pendingRequests += bucket.pendingRequests;
        totalsBucket.completeStudents += bucket.completeStudents;
      }
      const finishedTotals = finish(totalsBucket);
      const totals = {
        totalStudents: finishedTotals.totalStudents,
        missingDateOfBirth: finishedTotals.missingDateOfBirth,
        missingGuardian: finishedTotals.missingGuardian,
        missingGuardianEmail: finishedTotals.missingGuardianEmail,
        pendingRequests: finishedTotals.pendingRequests,
        completeStudents: finishedTotals.completeStudents,
        percentComplete: finishedTotals.percentComplete,
      };

      return { termId: term?.id ?? null, termName: term?.name ?? null, classes, totals };
    });
  }
}
