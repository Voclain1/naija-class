import * as crypto from "node:crypto";

import { Injectable } from "@nestjs/common";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  ValidationError,
  type ApproveParentJoinRequestInput,
  type ApproveParentJoinRequestResponse,
  type BulkApproveParentJoinResponse,
  type CreateParentJoinLinkInput,
  type CreateParentJoinLinkResponse,
  type ListParentJoinRequestsQuery,
  type ParentJoinCandidateDto,
  type ParentJoinInvitationStatus,
  type ParentJoinLinkDto,
  type ParentJoinRequestDto,
  type PublicParentJoinDto,
  type SubmitParentJoinInput,
  type SubmitParentJoinResponse,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { redactEmail } from "../../common/redact";
import { staffSiteUrl } from "../../common/school-site-url";
import { schoolSlugOf } from "../../common/slug/school-slug-of";
import { GuardiansService } from "../guardians/guardians.service";
import {
  matchClaim,
  nameTokens,
  type RosterStudent,
} from "./parent-join-matching";

// Parent join link (2026-12-31, docs/modules/parent-join-link.md).
//
// One shareable link per school, the parent shape of the staff join
// link. Parents TYPE their child's name + class — never pick from a
// roster — so no other child's name is shown and a wrong pick cannot
// happen. The typed claim is matched deterministically (STRONG / CHECK
// / NO_MATCH); a submission creates only a PENDING request, no account
// and no access. Owner/admin approval creates/links the Guardian
// (sibling reuse by email, parent-completion shape), links the child,
// applies a supplied DOB only when the record's is unknown, and issues
// the ordinary guardian invitation through GuardiansService.invite.
// Bulk approve touches STRONG claims only and re-validates each one at
// approval time; flagged claims are always one-by-one.
//
// Token: `skp_<schoolId>_<256-bit base64url>`, only the SHA-256 hash
// stored. The school-id prefix is not a secret; it lets the public
// routes pick the tenant and run under ordinary withTenant/RLS
// (staff-join / parent-completion pattern), so no SECURITY DEFINER.

const JOIN_TOKEN_PREFIX = "skp_";
const DEFAULT_TTL_DAYS = 30;
/** Spam brake sized for a big school: 722 students means 700+ claims. */
const MAX_PENDING_REQUESTS = 2000;
const ADMIN_ROLES = ["owner", "admin"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_MESSAGE =
  "Thank you. The school will check your details. If approved, you will get an email invitation to set your password and sign in to the parent portal.";

interface RequestContext {
  ipAddress: string | null;
  userAgent?: string | null;
}

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function parseJoinToken(raw: string): { schoolId: string } | null {
  if (!raw.startsWith(JOIN_TOKEN_PREFIX)) return null;
  const rest = raw.slice(JOIN_TOKEN_PREFIX.length);
  const sep = rest.indexOf("_");
  if (sep <= 0) return null;
  const schoolId = rest.slice(0, sep);
  const secret = rest.slice(sep + 1);
  if (!UUID_RE.test(schoolId) || secret.length < 40) return null;
  return { schoolId };
}

const LINK_SELECT = {
  id: true,
  label: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
  _count: { select: { requests: { where: { status: "PENDING" as const } } } },
} satisfies Prisma.ParentJoinLinkSelect;

type LinkRow = Prisma.ParentJoinLinkGetPayload<{ select: typeof LINK_SELECT }>;

function toLinkDto(row: LinkRow): ParentJoinLinkDto {
  return {
    id: row.id,
    label: row.label,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    pendingCount: row._count.requests,
  };
}

const REQUEST_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  relationship: true,
  email: true,
  phone: true,
  childName: true,
  classArmId: true,
  childDateOfBirth: true,
  matchTier: true,
  matchReasons: true,
  matchedStudentId: true,
  candidates: true,
  status: true,
  guardianId: true,
  studentGuardianId: true,
  reviewedAt: true,
  unlinkedAt: true,
  createdAt: true,
} satisfies Prisma.ParentJoinRequestSelect;

type RequestRow = Prisma.ParentJoinRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

function toRequestDto(
  row: RequestRow,
  classNames: Map<string, string>,
): ParentJoinRequestDto {
  return {
    id: row.id,
    firstName: row.firstName,
    lastName: row.lastName,
    relationship: row.relationship,
    email: row.email,
    phone: row.phone,
    childName: row.childName,
    classArmId: row.classArmId,
    classArmName: row.classArmId ? (classNames.get(row.classArmId) ?? null) : null,
    childDateOfBirth: row.childDateOfBirth
      ? row.childDateOfBirth.toISOString().slice(0, 10)
      : null,
    matchTier: row.matchTier,
    matchReasons: Array.isArray(row.matchReasons)
      ? row.matchReasons.filter((r): r is string => typeof r === "string")
      : [],
    matchedStudentId: row.matchedStudentId,
    candidates: Array.isArray(row.candidates)
      ? (row.candidates as unknown as ParentJoinCandidateDto[])
      : [],
    status: row.status,
    guardianId: row.guardianId,
    studentGuardianId: row.studentGuardianId,
    reviewedAt: row.reviewedAt,
    unlinkedAt: row.unlinkedAt,
    createdAt: row.createdAt,
  };
}

async function audit(
  db: Pick<PrismaClient, "auditLog">,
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
export class ParentJoinService {
  constructor(private readonly guardiansService: GuardiansService) {}

  // ---------------------------------------------------------------------
  // Admin: the link
  // ---------------------------------------------------------------------

  /** Creates the school's parent join link, revoking any previous live one. */
  async createLink(
    authCtx: AuthContext,
    input: CreateParentJoinLinkInput,
    reqCtx: RequestContext,
  ): Promise<CreateParentJoinLinkResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rawToken = `${JOIN_TOKEN_PREFIX}${authCtx.schoolId}_${crypto.randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(
      Date.now() + (input.ttlDays ?? DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000,
    );
    const link = await withTenant(authCtx.schoolId, async (db) => {
      const now = new Date();
      await db.parentJoinLink.updateMany({
        where: { revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      const created = await db.parentJoinLink.create({
        data: {
          schoolId: authCtx.schoolId,
          tokenHash: hashToken(rawToken),
          label: input.label ?? null,
          createdBy: authCtx.userId,
          expiresAt,
        },
        select: LINK_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-join.link.create",
        "parent_join_link", created.id, reqCtx.ipAddress, { expiresAt: expiresAt.toISOString(), context: "STAFF" });
      return created;
    });
    const joinUrl = staffSiteUrl(await schoolSlugOf(authCtx.schoolId), `/parent-join/${rawToken}`);
    return { link: toLinkDto(link), joinUrl };
  }

  async listLinks(authCtx: AuthContext): Promise<{ data: ParentJoinLinkDto[] }> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rows = await withTenant(authCtx.schoolId, (db) =>
      db.parentJoinLink.findMany({ select: LINK_SELECT, orderBy: { createdAt: "desc" }, take: 20 }),
    );
    return { data: rows.map(toLinkDto) };
  }

  async revokeLink(
    authCtx: AuthContext,
    linkId: string,
    reqCtx: RequestContext,
  ): Promise<ParentJoinLinkDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const link = UUID_RE.test(linkId)
        ? await db.parentJoinLink.findUnique({ where: { id: linkId }, select: LINK_SELECT })
        : null;
      if (!link) throw new NotFoundError("Join link not found.");
      if (link.revokedAt || link.expiresAt <= new Date()) {
        throw new ConflictError("JOIN_LINK_NOT_LIVE", "This join link is no longer live.");
      }
      const updated = await db.parentJoinLink.update({
        where: { id: link.id },
        data: { revokedAt: new Date() },
        select: LINK_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-join.link.revoke",
        "parent_join_link", link.id, reqCtx.ipAddress, { context: "STAFF" });
      return toLinkDto(updated);
    });
  }

  // ---------------------------------------------------------------------
  // Admin: the approval queue
  // ---------------------------------------------------------------------

  async listRequests(
    authCtx: AuthContext,
    query: ListParentJoinRequestsQuery,
  ): Promise<{ data: ParentJoinRequestDto[] }> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const [rows, arms] = await Promise.all([
        db.parentJoinRequest.findMany({
          where: { status: query.status },
          select: REQUEST_SELECT,
          orderBy: query.status === "PENDING" ? { createdAt: "asc" } : { createdAt: "desc" },
          take: query.limit,
        }),
        db.classArm.findMany({ select: { id: true, name: true } }),
      ]);
      const classNames = new Map(arms.map((arm) => [arm.id, arm.name]));
      return { data: rows.map((row) => toRequestDto(row, classNames)) };
    });
  }

  /**
   * Approve one claim: create/link the guardian (sibling reuse by
   * email), link the child, apply a supplied DOB only when unknown,
   * then issue the ordinary guardian invitation. The link work commits
   * first; an invitation refusal (already invited/active/disabled)
   * never undoes the approval — it is reported in invitationStatus.
   */
  async approveRequest(
    authCtx: AuthContext,
    requestId: string,
    input: ApproveParentJoinRequestInput,
    reqCtx: RequestContext,
  ): Promise<ApproveParentJoinRequestResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const approved = await withTenant(authCtx.schoolId, async (db) => {
      const request = await this.findPendingRequest(db, requestId);
      const studentId = input.studentId ?? request.matchedStudentId;
      if (!studentId) {
        throw new ValidationError(
          "PARENT_JOIN_NO_STUDENT",
          "This claim did not match a student. Choose the child first, or reject it.",
        );
      }
      const student = await db.student.findFirst({
        where: { id: studentId, status: "ACTIVE" },
        select: { id: true, dateOfBirthUnknown: true },
      });
      if (!student) throw new NotFoundError("Student not found.");

      // Claim first (guarded on PENDING) so two admins cannot apply twice.
      const claimed = await db.parentJoinRequest.updateMany({
        where: { id: request.id, status: "PENDING" },
        data: {
          status: "APPROVED",
          reviewedBy: authCtx.userId,
          reviewedAt: new Date(),
          matchedStudentId: studentId,
        },
      });
      if (claimed.count === 0) {
        throw new ConflictError("JOIN_REQUEST_ALREADY_REVIEWED", "This request has already been reviewed.");
      }

      let guardian = await db.guardian.findFirst({
        where: { email: { equals: request.email, mode: "insensitive" } },
        select: { id: true },
      });
      let guardianCreated = false;
      if (!guardian) {
        guardian = await db.guardian.create({
          data: {
            schoolId: authCtx.schoolId,
            firstName: request.firstName,
            lastName: request.lastName,
            relationship: request.relationship,
            phone: request.phone,
            email: request.email,
          },
          select: { id: true },
        });
        guardianCreated = true;
      }

      let link = await db.studentGuardian.findFirst({
        where: { studentId, guardianId: guardian.id },
        select: { id: true },
      });
      let guardianLinked = false;
      if (!link) {
        const primary = await db.studentGuardian.findFirst({
          where: { studentId, isPrimary: true },
          select: { id: true },
        });
        link = await db.studentGuardian.create({
          data: {
            schoolId: authCtx.schoolId,
            studentId,
            guardianId: guardian.id,
            isPrimary: !primary,
            canPickup: true,
          },
          select: { id: true },
        });
        guardianLinked = true;
      }

      if (request.childDateOfBirth && student.dateOfBirthUnknown) {
        await db.student.update({
          where: { id: studentId },
          data: { dateOfBirth: request.childDateOfBirth, dateOfBirthUnknown: false },
        });
      }

      const updated = await db.parentJoinRequest.update({
        where: { id: request.id },
        data: { guardianId: guardian.id, studentGuardianId: link.id },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-join.request.approve",
        "parent_join_request", request.id, reqCtx.ipAddress, {
          studentId,
          guardianId: guardian.id,
          guardianCreated,
          guardianLinked,
          matchTier: request.matchTier,
          context: "STAFF",
        });
      const arms = await db.classArm.findMany({ select: { id: true, name: true } });
      return {
        row: updated,
        guardianId: guardian.id,
        classNames: new Map(arms.map((arm) => [arm.id, arm.name])),
      };
    });

    const invitation = await this.issueInvitation(authCtx, approved.guardianId, reqCtx);
    return {
      request: toRequestDto(approved.row, approved.classNames),
      guardianId: approved.guardianId,
      invitationStatus: invitation.status,
      acceptUrl: invitation.acceptUrl,
    };
  }

  /**
   * One tap for the clean claims. Every STRONG claim is re-validated
   * against the live roster first (a guardian link or a second claim
   * may have appeared since submission); anything that no longer
   * qualifies is downgraded to CHECK and skipped, never approved.
   */
  async bulkApproveStrong(
    authCtx: AuthContext,
    reqCtx: RequestContext,
  ): Promise<BulkApproveParentJoinResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const strong = await withTenant(authCtx.schoolId, (db) =>
      db.parentJoinRequest.findMany({
        where: { status: "PENDING", matchTier: "STRONG" },
        select: { id: true },
        orderBy: { createdAt: "asc" },
        take: MAX_PENDING_REQUESTS,
      }),
    );
    let approved = 0;
    const skipped: BulkApproveParentJoinResponse["skipped"] = [];
    for (const { id } of strong) {
      const reason = await this.revalidateStrong(authCtx.schoolId, id);
      if (reason) {
        skipped.push({ requestId: id, reason });
        continue;
      }
      try {
        await this.approveRequest(authCtx, id, {}, reqCtx);
        approved += 1;
      } catch (error) {
        skipped.push({
          requestId: id,
          reason: error instanceof Error ? error.message : "could not approve",
        });
      }
    }
    return { approved, skipped };
  }

  /** Returns a skip reason (and downgrades to CHECK), or null if still STRONG. */
  private async revalidateStrong(schoolId: string, requestId: string): Promise<string | null> {
    return withTenant(schoolId, async (db) => {
      const request = await db.parentJoinRequest.findUnique({
        where: { id: requestId },
        select: {
          id: true, status: true, matchTier: true, matchedStudentId: true,
          email: true, childName: true, classArmId: true, childDateOfBirth: true,
        },
      });
      if (!request || request.status !== "PENDING" || request.matchTier !== "STRONG") {
        return "no longer waiting as a strong match";
      }
      if (!request.matchedStudentId || !request.classArmId) return "no matched student";
      const roster = await this.loadRoster(db, request.id);
      const result = matchClaim({
        childName: request.childName,
        classArmId: request.classArmId,
        childDateOfBirth: request.childDateOfBirth
          ? request.childDateOfBirth.toISOString().slice(0, 10)
          : null,
        roster,
      });
      if (result.tier === "STRONG" && result.matchedStudentId === request.matchedStudentId) {
        return null;
      }
      const reasons = result.reasons.length > 0 ? result.reasons : ["match changed since submission"];
      await db.parentJoinRequest.update({
        where: { id: request.id },
        data: { matchTier: "CHECK", matchReasons: reasons },
      });
      return reasons[0]!;
    });
  }

  async rejectRequest(
    authCtx: AuthContext,
    requestId: string,
    reqCtx: RequestContext,
  ): Promise<ParentJoinRequestDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const request = await this.findPendingRequest(db, requestId);
      const updated = await db.parentJoinRequest.update({
        where: { id: request.id },
        data: { status: "REJECTED", reviewedBy: authCtx.userId, reviewedAt: new Date() },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-join.request.reject",
        "parent_join_request", request.id, reqCtx.ipAddress, {
          matchTier: request.matchTier, context: "STAFF",
        });
      const arms = await db.classArm.findMany({ select: { id: true, name: true } });
      return toRequestDto(updated, new Map(arms.map((arm) => [arm.id, arm.name])));
    });
  }

  /**
   * Recovery for a wrong approval: remove the guardian-child link this
   * approval created/reused. Portal access to that child ends at once
   * (withGuardian resolves through StudentGuardian); audited.
   */
  async unlinkRequest(
    authCtx: AuthContext,
    requestId: string,
    reqCtx: RequestContext,
  ): Promise<ParentJoinRequestDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const request = UUID_RE.test(requestId)
        ? await db.parentJoinRequest.findUnique({ where: { id: requestId }, select: REQUEST_SELECT })
        : null;
      if (!request) throw new NotFoundError("Join request not found.");
      if (request.status !== "APPROVED" || !request.studentGuardianId || request.unlinkedAt) {
        throw new ConflictError(
          "PARENT_JOIN_NOT_LINKED",
          "This request has no live parent-child link to remove.",
        );
      }
      await db.studentGuardian.deleteMany({ where: { id: request.studentGuardianId } });
      const updated = await db.parentJoinRequest.update({
        where: { id: request.id },
        data: { unlinkedAt: new Date() },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "parent-join.request.unlink",
        "parent_join_request", request.id, reqCtx.ipAddress, {
          studentId: request.matchedStudentId,
          guardianId: request.guardianId,
          context: "STAFF",
        });
      const arms = await db.classArm.findMany({ select: { id: true, name: true } });
      return toRequestDto(updated, new Map(arms.map((arm) => [arm.id, arm.name])));
    });
  }

  private async findPendingRequest(db: PrismaClient, requestId: string) {
    const request = UUID_RE.test(requestId)
      ? await db.parentJoinRequest.findUnique({ where: { id: requestId }, select: REQUEST_SELECT })
      : null;
    if (!request) throw new NotFoundError("Join request not found.");
    if (request.status !== "PENDING") {
      throw new ConflictError(
        "JOIN_REQUEST_ALREADY_REVIEWED",
        "This request has already been reviewed.",
      );
    }
    return request;
  }

  private async issueInvitation(
    authCtx: AuthContext,
    guardianId: string,
    reqCtx: RequestContext,
  ): Promise<{ status: ParentJoinInvitationStatus; acceptUrl: string | null }> {
    try {
      const invited = await this.guardiansService.invite(authCtx, guardianId, {
        ipAddress: reqCtx.ipAddress,
        userAgent: reqCtx.userAgent ?? null,
      });
      return { status: "SENT", acceptUrl: invited.acceptUrl };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code: unknown }).code)
          : "";
      if (code === "INVITATION_ALREADY_PENDING") return { status: "ALREADY_INVITED", acceptUrl: null };
      if (code === "GUARDIAN_ALREADY_ACTIVE") return { status: "ALREADY_ACTIVE", acceptUrl: null };
      if (code === "GUARDIAN_PORTAL_DISABLED") return { status: "PORTAL_DISABLED", acceptUrl: null };
      return { status: "FAILED", acceptUrl: null };
    }
  }

  // ---------------------------------------------------------------------
  // Public: the link itself is the authorization (throttled at controller)
  // ---------------------------------------------------------------------

  private async resolveLiveLink(rawToken: string) {
    const parsed = parseJoinToken(rawToken);
    if (!parsed) throw new NotFoundError("This join link is not valid.");
    const link = await withTenant(parsed.schoolId, (db) =>
      db.parentJoinLink.findUnique({
        where: { tokenHash: hashToken(rawToken) },
        select: { id: true, schoolId: true, expiresAt: true, revokedAt: true },
      }),
    );
    if (!link) throw new NotFoundError("This join link is not valid.");
    if (link.revokedAt || link.expiresAt <= new Date()) {
      throw new GoneError(
        "JOIN_LINK_EXPIRED",
        "This join link has expired. Ask the school for a new one.",
      );
    }
    return link;
  }

  async getPublicJoin(rawToken: string): Promise<PublicParentJoinDto> {
    const link = await this.resolveLiveLink(rawToken);
    return withTenant(link.schoolId, async (db) => {
      const [school, arms] = await Promise.all([
        db.school.findUnique({ where: { id: link.schoolId }, select: { name: true } }),
        db.classArm.findMany({
          where: { isActive: true },
          select: { id: true, name: true, classLevel: { select: { name: true, orderIndex: true } } },
          orderBy: [{ classLevel: { orderIndex: "asc" } }, { name: "asc" }],
        }),
      ]);
      if (!school) throw new NotFoundError("This join link is not valid.");
      return {
        context: "PARENT" as const,
        schoolName: school.name,
        expiresAt: link.expiresAt,
        classes: arms.map((arm) => ({
          id: arm.id,
          name: arm.name,
          classLevelName: arm.classLevel.name,
        })),
      };
    });
  }

  /**
   * Current-term roster for matching. `excludeRequestId` keeps a claim
   * from counting itself as "another pending claim" on revalidation.
   */
  private async loadRoster(
    db: PrismaClient,
    excludeRequestId?: string,
  ): Promise<RosterStudent[]> {
    const [students, pendingClaims] = await Promise.all([
      db.student.findMany({
        where: { status: "ACTIVE" },
        select: {
          id: true,
          firstName: true,
          middleName: true,
          lastName: true,
          dateOfBirth: true,
          guardians: { select: { id: true }, take: 1 },
          enrollments: {
            where: { term: { isCurrent: true }, status: "ENROLLED" },
            select: { classArmId: true, classArm: { select: { name: true } } },
            take: 1,
          },
        },
      }),
      db.parentJoinRequest.findMany({
        where: {
          status: "PENDING",
          matchedStudentId: { not: null },
          ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
        },
        select: { matchedStudentId: true },
      }),
    ]);
    const pendingStudents = new Set(pendingClaims.map((claim) => claim.matchedStudentId));
    return students.map((student) => ({
      id: student.id,
      firstName: student.firstName,
      middleName: student.middleName,
      lastName: student.lastName,
      dateOfBirth: student.dateOfBirth,
      classArmId: student.enrollments[0]?.classArmId ?? null,
      classArmName: student.enrollments[0]?.classArm.name ?? null,
      hasGuardian: student.guardians.length > 0,
      hasPendingClaim: pendingStudents.has(student.id),
    }));
  }

  async submitRequest(
    rawToken: string,
    input: SubmitParentJoinInput,
    reqCtx: RequestContext,
  ): Promise<SubmitParentJoinResponse> {
    const link = await this.resolveLiveLink(rawToken);
    return withTenant(link.schoolId, async (db) => {
      const childKeys = input.children.map((child) =>
        nameTokens(child.childName).sort().join(" "),
      );
      if (new Set(childKeys).size !== childKeys.length) {
        throw new ValidationError(
          "PARENT_JOIN_DUPLICATE_CHILD",
          "The same child was entered twice. Remove the duplicate and send again.",
        );
      }
      const [arms, duplicates, pendingCount] = await Promise.all([
        db.classArm.findMany({
          where: { id: { in: input.children.map((child) => child.classArmId) }, isActive: true },
          select: { id: true },
        }),
        db.parentJoinRequest.findFirst({
          where: { email: input.email, status: "PENDING", childNameKey: { in: childKeys } },
          select: { id: true },
        }),
        db.parentJoinRequest.count({ where: { status: "PENDING" } }),
      ]);
      if (arms.length !== new Set(input.children.map((child) => child.classArmId)).size) {
        throw new ValidationError(
          "PARENT_JOIN_CLASS_NOT_FOUND",
          "Please choose your child's class from the list.",
        );
      }
      if (duplicates) {
        throw new ConflictError(
          "JOIN_REQUEST_ALREADY_PENDING",
          "You have already sent details for this child. The school will review them — you do not need to send them again.",
        );
      }
      if (pendingCount + input.children.length > MAX_PENDING_REQUESTS) {
        throw new ConflictError(
          "JOIN_QUEUE_FULL",
          "This school has many requests waiting for review. Please try again later or contact the school.",
        );
      }

      const roster = await this.loadRoster(db);
      const createdIds: string[] = [];
      for (const [index, child] of input.children.entries()) {
        const result = matchClaim({
          childName: child.childName,
          classArmId: child.classArmId,
          childDateOfBirth: child.dateOfBirth ?? null,
          roster,
        });
        let created;
        try {
          created = await db.parentJoinRequest.create({
            data: {
              schoolId: link.schoolId,
              linkId: link.id,
              firstName: input.firstName,
              lastName: input.lastName,
              relationship: input.relationship,
              email: input.email,
              phone: input.phone,
              childName: child.childName,
              childNameKey: childKeys[index]!,
              classArmId: child.classArmId,
              childDateOfBirth: child.dateOfBirth
                ? new Date(`${child.dateOfBirth}T00:00:00.000Z`)
                : null,
              matchTier: result.tier,
              matchReasons: result.reasons,
              matchedStudentId: result.matchedStudentId,
              candidates: result.candidates.map((candidate) => ({
                studentId: candidate.id,
                studentName: [candidate.firstName, candidate.middleName, candidate.lastName]
                  .filter(Boolean)
                  .join(" "),
                classArmId: candidate.classArmId,
                classArmName: candidate.classArmName,
              })),
            },
            select: { id: true },
          });
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
            throw new ConflictError(
              "JOIN_REQUEST_ALREADY_PENDING",
              "You have already sent details for this child. The school will review them — you do not need to send them again.",
            );
          }
          throw error;
        }
        createdIds.push(created.id);
        await audit(db, link.schoolId, null, "parent-join.request.submit",
          "parent_join_request", created.id, reqCtx.ipAddress, {
            email: redactEmail(input.email),
            matchTier: result.tier,
            context: "PARENT",
          });

        // A second claim on the same child flags BOTH: an earlier STRONG
        // claim must not stay bulk-approvable once another parent claims
        // the same child — a human decides between them.
        if (result.matchedStudentId) {
          await db.parentJoinRequest.updateMany({
            where: {
              status: "PENDING",
              matchTier: "STRONG",
              matchedStudentId: result.matchedStudentId,
              id: { not: created.id },
            },
            data: {
              matchTier: "CHECK",
              matchReasons: ["another parent claim for this child is waiting"],
            },
          });
          // Later siblings in this same submission see this claim too.
          const rosterEntry = roster.find((entry) => entry.id === result.matchedStudentId);
          if (rosterEntry) rosterEntry.hasPendingClaim = true;
        }
      }
      return { submitted: createdIds.length, message: GENERIC_MESSAGE };
    });
  }
}
