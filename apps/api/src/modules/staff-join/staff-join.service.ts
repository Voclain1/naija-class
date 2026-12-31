import * as crypto from "node:crypto";

import { Injectable } from "@nestjs/common";

import { Prisma, withTenant, type PrismaClient } from "@school-kit/db";
import {
  ConflictError,
  GoneError,
  NotFoundError,
  type ApproveStaffJoinRequestInput,
  type ApproveStaffJoinRequestResponse,
  type CreateStaffJoinLinkInput,
  type CreateStaffJoinLinkResponse,
  type ListStaffJoinRequestsQuery,
  type PublicStaffJoinDto,
  type StaffJoinLinkDto,
  type StaffJoinRequestDto,
  type SubmitStaffJoinInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { redactEmail } from "../../common/redact";
import { staffSiteUrl } from "../../common/school-site-url";
import { schoolSlugOf } from "../../common/slug/school-slug-of";
import { UsersService } from "../users/users.service";

// Staff join link (2026-12-31, docs/modules/staff-join-link.md).
//
// One shareable link per school. Staff submit their own details; NOTHING is
// created from a submission alone — an owner/admin approves from the queue
// and approval issues the ordinary staff invitation through
// UsersService.invite, so every existing invite gate (owner-only admin
// invites, appointment delegation ceiling, duplicate refusals, invitation
// email + copy link) applies unchanged. The applicant never picks a role.
//
// Token: `skj_<schoolId>_<256-bit base64url>`, only the SHA-256 hash stored.
// The school-id prefix is not a secret; it lets the public routes pick the
// tenant and run under ordinary withTenant/RLS (parent-completion pattern),
// so this feature adds no SECURITY DEFINER function.

const JOIN_TOKEN_PREFIX = "skj_";
const DEFAULT_TTL_DAYS = 30;
/** Spam brake: a school with this many unreviewed requests must review first. */
const MAX_PENDING_REQUESTS = 200;
const ADMIN_ROLES = ["owner", "admin"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
} satisfies Prisma.StaffJoinLinkSelect;

type LinkRow = Prisma.StaffJoinLinkGetPayload<{ select: typeof LINK_SELECT }>;

function toLinkDto(row: LinkRow): StaffJoinLinkDto {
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
  email: true,
  phone: true,
  position: true,
  status: true,
  reviewedAt: true,
  invitationId: true,
  createdAt: true,
} satisfies Prisma.StaffJoinRequestSelect;

type RequestRow = Prisma.StaffJoinRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

function toRequestDto(row: RequestRow): StaffJoinRequestDto {
  return { ...row };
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
export class StaffJoinService {
  constructor(private readonly usersService: UsersService) {}

  // ---------------------------------------------------------------------
  // Admin: the link
  // ---------------------------------------------------------------------

  /** Creates the school's join link, revoking any previous live one. */
  async createLink(
    authCtx: AuthContext,
    input: CreateStaffJoinLinkInput,
    reqCtx: RequestContext,
  ): Promise<CreateStaffJoinLinkResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rawToken = `${JOIN_TOKEN_PREFIX}${authCtx.schoolId}_${crypto.randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(
      Date.now() + (input.ttlDays ?? DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000,
    );
    const link = await withTenant(authCtx.schoolId, async (db) => {
      const now = new Date();
      // One live link per school: rotating ends the old one immediately,
      // so a leaked link is killed by issuing its replacement.
      await db.staffJoinLink.updateMany({
        where: { revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      const created = await db.staffJoinLink.create({
        data: {
          schoolId: authCtx.schoolId,
          tokenHash: hashToken(rawToken),
          label: input.label ?? null,
          createdBy: authCtx.userId,
          expiresAt,
        },
        select: LINK_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "staff-join.link.create",
        "staff_join_link", created.id, reqCtx.ipAddress, { expiresAt: expiresAt.toISOString() });
      return created;
    });
    const joinUrl = staffSiteUrl(await schoolSlugOf(authCtx.schoolId), `/join/${rawToken}`);
    return { link: toLinkDto(link), joinUrl };
  }

  async listLinks(authCtx: AuthContext): Promise<{ data: StaffJoinLinkDto[] }> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rows = await withTenant(authCtx.schoolId, (db) =>
      db.staffJoinLink.findMany({ select: LINK_SELECT, orderBy: { createdAt: "desc" }, take: 20 }),
    );
    return { data: rows.map(toLinkDto) };
  }

  async revokeLink(
    authCtx: AuthContext,
    linkId: string,
    reqCtx: RequestContext,
  ): Promise<StaffJoinLinkDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const link = UUID_RE.test(linkId)
        ? await db.staffJoinLink.findUnique({ where: { id: linkId }, select: LINK_SELECT })
        : null;
      if (!link) throw new NotFoundError("Join link not found.");
      if (link.revokedAt || link.expiresAt <= new Date()) {
        throw new ConflictError("JOIN_LINK_NOT_LIVE", "This join link is no longer live.");
      }
      const updated = await db.staffJoinLink.update({
        where: { id: link.id },
        data: { revokedAt: new Date() },
        select: LINK_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "staff-join.link.revoke",
        "staff_join_link", link.id, reqCtx.ipAddress, {});
      return toLinkDto(updated);
    });
  }

  // ---------------------------------------------------------------------
  // Admin: the approval queue
  // ---------------------------------------------------------------------

  async listRequests(
    authCtx: AuthContext,
    query: ListStaffJoinRequestsQuery,
  ): Promise<{ data: StaffJoinRequestDto[] }> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const rows = await withTenant(authCtx.schoolId, (db) =>
      db.staffJoinRequest.findMany({
        where: { status: query.status },
        select: REQUEST_SELECT,
        orderBy: { createdAt: "asc" },
        take: MAX_PENDING_REQUESTS,
      }),
    );
    return { data: rows.map(toRequestDto) };
  }

  /**
   * Approve = issue the ordinary invitation (UsersService.invite, with all
   * its gates) and stamp the request. Invite first: if it refuses (email
   * taken, admin role needs owner, …) the request stays PENDING and the
   * admin sees the plain reason. A concurrent double-approve loses on the
   * invitation's own pending-duplicate refusal.
   */
  async approveRequest(
    authCtx: AuthContext,
    requestId: string,
    input: ApproveStaffJoinRequestInput,
    reqCtx: RequestContext,
  ): Promise<ApproveStaffJoinRequestResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    const request = await withTenant(authCtx.schoolId, (db) =>
      this.findPendingRequest(db, requestId),
    );
    const invited = await this.usersService.invite(
      authCtx,
      {
        email: request.email,
        firstName: request.firstName,
        lastName: request.lastName,
        roleKey: input.roleKey ?? "teacher",
        ...(input.appointmentRoleKeys?.length
          ? { appointmentRoleKeys: input.appointmentRoleKeys }
          : {}),
      },
      { ipAddress: reqCtx.ipAddress, userAgent: reqCtx.userAgent ?? null },
    );
    const updated = await withTenant(authCtx.schoolId, async (db) => {
      const row = await db.staffJoinRequest.update({
        where: { id: request.id },
        data: {
          status: "APPROVED",
          reviewedBy: authCtx.userId,
          reviewedAt: new Date(),
          invitationId: invited.invitation.id,
        },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "staff-join.request.approve",
        "staff_join_request", request.id, reqCtx.ipAddress, {
          email: redactEmail(request.email),
          roleKey: input.roleKey ?? "teacher",
          invitationId: invited.invitation.id,
        });
      return row;
    });
    return {
      request: toRequestDto(updated),
      invitationId: invited.invitation.id,
      acceptUrl: invited.acceptUrl,
      emailDelivery: invited.emailDelivery,
    };
  }

  async rejectRequest(
    authCtx: AuthContext,
    requestId: string,
    reqCtx: RequestContext,
  ): Promise<StaffJoinRequestDto> {
    await assertUserActiveAndHasOneOf(authCtx, ADMIN_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const request = await this.findPendingRequest(db, requestId);
      const updated = await db.staffJoinRequest.update({
        where: { id: request.id },
        data: { status: "REJECTED", reviewedBy: authCtx.userId, reviewedAt: new Date() },
        select: REQUEST_SELECT,
      });
      await audit(db, authCtx.schoolId, authCtx.userId, "staff-join.request.reject",
        "staff_join_request", request.id, reqCtx.ipAddress, {
          email: redactEmail(request.email),
        });
      return toRequestDto(updated);
    });
  }

  private async findPendingRequest(db: PrismaClient, requestId: string) {
    const request = UUID_RE.test(requestId)
      ? await db.staffJoinRequest.findUnique({ where: { id: requestId }, select: REQUEST_SELECT })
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

  // ---------------------------------------------------------------------
  // Public: the link itself is the authorization (throttled at controller)
  // ---------------------------------------------------------------------

  private async resolveLiveLink(rawToken: string) {
    const parsed = parseJoinToken(rawToken);
    if (!parsed) throw new NotFoundError("This join link is not valid.");
    const link = await withTenant(parsed.schoolId, (db) =>
      db.staffJoinLink.findUnique({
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

  async getPublicJoin(rawToken: string): Promise<PublicStaffJoinDto> {
    const link = await this.resolveLiveLink(rawToken);
    const school = await withTenant(link.schoolId, (db) =>
      db.school.findUnique({ where: { id: link.schoolId }, select: { name: true } }),
    );
    if (!school) throw new NotFoundError("This join link is not valid.");
    return { schoolName: school.name, expiresAt: link.expiresAt };
  }

  async submitRequest(
    rawToken: string,
    input: SubmitStaffJoinInput,
    reqCtx: RequestContext,
  ): Promise<StaffJoinRequestDto> {
    const link = await this.resolveLiveLink(rawToken);
    return withTenant(link.schoolId, async (db) => {
      const [existingUser, pendingInvitation, pendingRequest, pendingCount] = await Promise.all([
        db.user.findFirst({ where: { email: input.email }, select: { id: true } }),
        db.invitation.findFirst({
          where: { email: input.email, acceptedAt: null, expiresAt: { gt: new Date() } },
          select: { id: true },
        }),
        db.staffJoinRequest.findFirst({
          where: { email: input.email, status: "PENDING" },
          select: { id: true },
        }),
        db.staffJoinRequest.count({ where: { status: "PENDING" } }),
      ]);
      if (existingUser || pendingInvitation) {
        throw new ConflictError(
          "JOIN_EMAIL_ALREADY_KNOWN",
          "This email already has an account or invitation at this school. Sign in, or ask the school to resend your invitation.",
        );
      }
      if (pendingRequest) {
        throw new ConflictError(
          "JOIN_REQUEST_ALREADY_PENDING",
          "You have already sent your details. The school will review them and email you an invitation if approved.",
        );
      }
      if (pendingCount >= MAX_PENDING_REQUESTS) {
        throw new ConflictError(
          "JOIN_QUEUE_FULL",
          "This school has many requests waiting for review. Please try again later or contact the school.",
        );
      }
      const created = await db.staffJoinRequest.create({
        data: {
          schoolId: link.schoolId,
          linkId: link.id,
          firstName: input.firstName,
          lastName: input.lastName,
          email: input.email,
          phone: input.phone,
          position: input.position,
        },
        select: REQUEST_SELECT,
      });
      await audit(db, link.schoolId, null, "staff-join.request.submit",
        "staff_join_request", created.id, reqCtx.ipAddress, {
          email: redactEmail(input.email),
        });
      return toRequestDto(created);
    });
  }
}
