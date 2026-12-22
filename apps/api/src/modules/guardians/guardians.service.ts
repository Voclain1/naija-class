import * as crypto from "node:crypto";
import { Injectable, Logger, Optional } from "@nestjs/common";

import { Prisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  deriveGuardianPortalStatus,
  type CreateGuardianInput,
  type CreateAndLinkGuardianInput,
  type CreateStudentGuardianLinkResponse,
  type GuardianDetailDto,
  type GuardianDto,
  type GuardianListResponse,
  type GuardianPortalStatusDto,
  type InviteGuardianResponse,
  type ResendGuardianInviteResponse,
  type RevokeGuardianInviteResponse,
  type GuardianPortalAccessResponse,
  type SendGuardianPasswordResetResponse,
  type LinkExistingGuardianInput,
  type ListGuardiansQuery,
  type UpdateGuardianInput,
  type UpdateStudentGuardianLinkInput,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { EmailService } from "../../common/email/email.service.js";
import { redactEmail, redactPhone } from "../../common/redact";
import { normalizeNigerianPhone, TermiiService } from "../../common/termii/termii.service.js";
import { PaidMessagingService } from "../notifications/messaging/paid-messaging.service";
import { NotificationPreferencesService } from "../notifications/notification-preferences.service";
import { smsSenderFor } from "../../common/termii/sms-sender";
import { parentSiteUrl } from "../../common/school-site-url";
import { schoolSlugOf } from "../../common/slug/school-slug-of";

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// Audit-action naming — singular resource, dotted verb. Matches the slice-4
// students convention (student.create, student.update, …). The link table
// uses the singular-hyphenated form student-guardian.{create,update,delete}
// (per docs/modules/phase-1.md line 1140-1141).
const AUDIT = {
  guardianCreate: "guardian.create",
  guardianUpdate: "guardian.update",
  guardianDelete: "guardian.delete",
  guardianInvite: "guardian.invite",
  guardianInviteResend: "guardian.invite-resend",
  guardianInviteRevoke: "guardian.invite-revoke",
  guardianPortalDeactivate: "guardian.portal-deactivate",
  guardianPortalReactivate: "guardian.portal-reactivate",
  guardianPasswordResetSend: "guardian.password-reset-send",
  linkCreate: "student-guardian.create",
  linkUpdate: "student-guardian.update",
  linkDelete: "student-guardian.delete",
} as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// Phase 4 / Slice 2 — same 7-day TTL as staff invitations (users.service.ts),
// same reasoning: a week of inbox attention is plenty. Not shared as an
// import between the two services — genuinely independent constants that
// happen to agree, same precedent as the onboarding-step-3 copy
// users.service.ts already documents.
const GUARDIAN_INVITATION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
// Same 1-hour TTL as the parent's own Forgot password (portal-auth.service.ts).
const GUARDIAN_PASSWORD_RESET_TTL_MS = 1000 * 60 * 60;


@Injectable()
export class GuardiansService {
  private readonly logger = new Logger(GuardiansService.name);

  // Phase 4 / Slice 6 — invite() sends real email/SMS through these,
  // gated by NotificationPreferencesService.getEnabledChannels. See
  // docs/modules/phase-4.md §8 D5.
  constructor(
    private readonly email: EmailService,
    private readonly termii: TermiiService,
    private readonly notificationPreferences: NotificationPreferencesService,
    @Optional() private readonly paidNotifications?: PaidMessagingService,
  ) {}

  // ----------------------------------------------------------------------
  // list — cursor-paginated, id ASC. Search OR'd across firstName,
  // lastName, phone (case-insensitive). studentId filter joins via the
  // link table.
  // ----------------------------------------------------------------------
  async list(
    authCtx: AuthContext,
    query: ListGuardiansQuery,
  ): Promise<GuardianListResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary"]);

    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT);

    return withTenant(authCtx.schoolId, async (db) => {
      const where: Prisma.GuardianWhereInput = {};
      if (query.cursor) where.id = { gt: query.cursor };
      if (query.search) {
        const s = query.search.trim();
        where.OR = [
          { firstName: { contains: s, mode: "insensitive" } },
          { lastName: { contains: s, mode: "insensitive" } },
          { phone: { contains: s, mode: "insensitive" } },
        ];
      }
      if (query.studentId) {
        where.students = { some: { studentId: query.studentId } };
      }
      const statusWhere = query.portalStatus ? portalStatusWhere(query.portalStatus, new Date()) : null;

      const rows = await db.guardian.findMany({
        where: statusWhere ? { AND: [where, statusWhere] } : where,
        select: {
          ...GUARDIAN_SELECT,
          students: {
            select: {
              student: { select: { id: true, firstName: true, lastName: true, admissionNumber: true } },
            },
          },
        },
        orderBy: { id: "asc" },
        take: limit + 1,
      });

      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const cursor = hasNext ? page[page.length - 1].id : undefined;

      return {
        data: page.map((row) => ({
          ...toGuardianDto(row),
          children: row.students
            .map((link) => ({
              studentId: link.student.id,
              firstName: link.student.firstName,
              lastName: link.student.lastName,
              admissionNumber: link.student.admissionNumber,
            }))
            .sort((a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName)),
        })),
        meta: cursor === undefined ? {} : { cursor },
      };
    });
  }

  // ----------------------------------------------------------------------
  // findById — detail with linked students.
  // ----------------------------------------------------------------------
  async findById(authCtx: AuthContext, id: string): Promise<GuardianDetailDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin", "principal", "head_teacher", "vice_principal", "assistant_head_teacher", "guidance_counsellor", "secretary"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const row = await db.guardian.findUnique({
        where: { id },
        select: {
          ...GUARDIAN_SELECT,
          students: {
            select: {
              id: true,
              studentId: true,
              isPrimary: true,
              canPickup: true,
              student: {
                select: {
                  admissionNumber: true,
                  firstName: true,
                  lastName: true,
                },
              },
            },
          },
        },
      });
      if (!row) throw new NotFoundError("Guardian not found.");
      return {
        ...toGuardianDto(row),
        students: row.students.map((link) => ({
          linkId: link.id,
          studentId: link.studentId,
          admissionNumber: link.student.admissionNumber,
          firstName: link.student.firstName,
          lastName: link.student.lastName,
          isPrimary: link.isPrimary,
          canPickup: link.canPickup,
        })),
      };
    });
  }

  // ----------------------------------------------------------------------
  // create — flat /guardians, no link.
  // ----------------------------------------------------------------------
  async create(
    authCtx: AuthContext,
    input: CreateGuardianInput,
    reqCtx: RequestContext,
  ): Promise<GuardianDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      let created;
      try {
        created = await db.guardian.create({
          data: guardianCreateData(authCtx.schoolId, input),
          select: GUARDIAN_SELECT,
        });
      } catch (e) {
        throw mapGuardianEmailUniqueViolation(e);
      }

      await writeGuardianCreateAudit(db, authCtx, reqCtx, created.id, created.relationship);

      return toGuardianDto(created);
    });
  }

  // ----------------------------------------------------------------------
  // update — partial. Phone has no unique constraint (spec — explicitly
  // shareable). Email does: Phase 4 / Slice 2 added @@unique([schoolId,
  // email]) on Guardian for portal login (schema.prisma ~line 571). This
  // comment used to say "zero unique constraints" — that was true before
  // Slice 2 and was never updated, which is exactly how create()/
  // createAndLink() shipped without P2002 handling too (fixed alongside
  // this comment — see mapGuardianEmailUniqueViolation).
  // ----------------------------------------------------------------------
  async update(
    authCtx: AuthContext,
    id: string,
    input: UpdateGuardianInput,
    reqCtx: RequestContext,
  ): Promise<GuardianDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");

      const data: Prisma.GuardianUpdateInput = {};
      if (input.firstName !== undefined) data.firstName = input.firstName;
      if (input.lastName !== undefined) data.lastName = input.lastName;
      if (input.relationship !== undefined) data.relationship = input.relationship;
      if (input.phone !== undefined) data.phone = input.phone;
      if (input.email !== undefined) data.email = input.email;
      if (input.occupation !== undefined) data.occupation = input.occupation;
      if (input.employer !== undefined) data.employer = input.employer;
      if (input.address !== undefined) data.address = input.address;
      if (input.notes !== undefined) data.notes = input.notes;

      let updated;
      try {
        updated = await db.guardian.update({
          where: { id },
          data,
          select: GUARDIAN_SELECT,
        });
      } catch (e) {
        throw mapGuardianEmailUniqueViolation(e);
      }

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianUpdate,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          // Field names only — no values — so PII can't leak through audit
          // metadata. Same discipline as students.service.update.
          metadata: { changed: Object.keys(data) },
        },
      });

      return toGuardianDto(updated);
    });
  }

  // ----------------------------------------------------------------------
  // invite — POST /guardians/:id/invite (Phase 4 / Slice 2, D2). Admin
  // triggers a guardian portal invitation. No request body — the guardian's
  // email is already on the row; there is nothing else to submit.
  // ----------------------------------------------------------------------
  async invite(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<InviteGuardianResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    const result = await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          passwordHash: true,
          portalDisabledAt: true,
        },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");
      // 2026-10-02 — no invitation while the school has switched access off.
      // An accepted link would set a password the guard then refuses, so the
      // parent would be handed something that looks like access and is not.
      // Reactivate first; deactivation keeps the password, so a parent who
      // already had access usually needs no invitation at all.
      if (existing.portalDisabledAt !== null) {
        throw new ConflictError(
          "GUARDIAN_PORTAL_DISABLED",
          "Portal access is switched off for this guardian. Turn it back on before sending an invitation.",
        );
      }
      if (!existing.email) {
        throw new ValidationError(
          "GUARDIAN_HAS_NO_EMAIL",
          "This guardian has no email on file. Add one before sending a portal invitation.",
        );
      }
      // 2026-09-16 — an active parent must not be issued a set-password link.
      // The accept endpoint now refuses to overwrite a password regardless
      // (that is the security boundary); refusing here too means staff are
      // never handed a link that looks usable and is not.
      if (existing.passwordHash !== null) {
        throw new ConflictError(
          "GUARDIAN_ALREADY_ACTIVE",
          "This guardian already has portal access. They can reset their own password from the portal's sign-in page.",
        );
      }

      // Reject a second invite while one is still outstanding. Guardian
      // has no unique constraint that would enforce this at the DB level
      // (unlike staff, where the email+outstanding-invitation check in
      // UsersService.invite serves the same purpose) — checked explicitly.
      const outstanding = await db.guardianInvitation.findFirst({
        // revokedAt: null added 2026-09-16 — a revoked invitation is not
        // outstanding, so it must not block a fresh invite. Without this a
        // revoke would lock the guardian out of being re-invited until the old
        // row expired, which is the opposite of what revoke is for.
        where: { guardianId: id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      if (outstanding) {
        throw new ConflictError(
          "INVITATION_ALREADY_PENDING",
          "This guardian already has an outstanding portal invitation.",
        );
      }

      const now = new Date();

      const invitation = await db.guardianInvitation.create({
        data: {
          schoolId: authCtx.schoolId,
          guardianId: id,
          tokenHash,
          invitedBy: authCtx.userId,
          expiresAt: new Date(now.getTime() + GUARDIAN_INVITATION_TTL_MS),
        },
      });

      const updated = await db.guardian.update({
        where: { id },
        data: { portalInvitedAt: now },
        select: { portalInvitedAt: true },
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianInvite,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { email: redactEmail(existing.email) },
        },
      });

      const school = await db.school.findUniqueOrThrow({
        where: { id: authCtx.schoolId },
        select: { name: true, smsSenderId: true, smsSenderStatus: true },
      });

      await this.paidNotifications?.queueEventInTransaction(
        db, authCtx.schoolId, "messaging.guardian-invitation", invitation.id, [id],
      );

      return {
        invitationId: invitation.id,
        portalInvitedAt: updated.portalInvitedAt as Date,
        email: existing.email,
        phone: existing.phone,
        firstName: existing.firstName,
        schoolName: school.name,
        smsSender: smsSenderFor(school),
      };
    });

    // The committed invitation's secret URL is returned to the authorized
    // caller for the existing copy panel and legacy delivery. The WhatsApp
    // journal only takes the internal invitation ID.
    const acceptUrl = parentSiteUrl(await schoolSlugOf(authCtx.schoolId), `/invitations/${rawToken}`);

    await this.deliverInvitation({
      schoolId: authCtx.schoolId, invitationId: result.invitationId,
      schoolName: result.schoolName,
      smsSender: result.smsSender,
      firstName: result.firstName,
      email: result.email,
      phone: result.phone,
      acceptUrl,
    });

    return { guardianId: id, portalInvitedAt: result.portalInvitedAt, acceptUrl };
  }

  // ----------------------------------------------------------------------
  // resendInvite — POST /guardians/:id/invite/resend (2026-09-16).
  //
  // WHY THIS EXISTS: an invitation could previously be issued once and then
  // only waited out. The accept link is shown once in the admin's browser and
  // never stored, delivery is best-effort (a Resend/Termii failure is logged,
  // not surfaced), and the TTL is 7 days — so "the parent never got it" meant
  // a week of nothing. In production on 2026-09-16, 5 of 17 real invitations
  // had expired unaccepted.
  //
  // A resend REVOKES the outstanding invitation and issues a new one in the
  // SAME transaction. That ordering is the point: the link in the old email
  // stops working the instant the new one exists, so two live credentials for
  // one parent never coexist. It is deliberately not "extend the expiry",
  // which would leave the original token — possibly sent to a wrong address —
  // alive for longer.
  // ----------------------------------------------------------------------
  async resendInvite(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<ResendGuardianInviteResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    const result = await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          passwordHash: true,
          portalDisabledAt: true,
        },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");
      // 2026-10-02 — no invitation while the school has switched access off.
      // An accepted link would set a password the guard then refuses, so the
      // parent would be handed something that looks like access and is not.
      // Reactivate first; deactivation keeps the password, so a parent who
      // already had access usually needs no invitation at all.
      if (existing.portalDisabledAt !== null) {
        throw new ConflictError(
          "GUARDIAN_PORTAL_DISABLED",
          "Portal access is switched off for this guardian. Turn it back on before sending an invitation.",
        );
      }
      if (!existing.email) {
        throw new ValidationError(
          "GUARDIAN_HAS_NO_EMAIL",
          "This guardian has no email on file. Add one before sending a portal invitation.",
        );
      }
      // An active parent must not be handed a fresh set-password link by
      // school staff: that is a password reset, and the portal has its own
      // self-service one that proves control of the mailbox.
      if (existing.passwordHash !== null) {
        throw new ConflictError(
          "GUARDIAN_ALREADY_ACTIVE",
          "This guardian already has portal access. They can reset their own password from the portal's sign-in page.",
        );
      }

      const now = new Date();
      const { count } = await db.guardianInvitation.updateMany({
        where: { guardianId: id, acceptedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });

      const invitation = await db.guardianInvitation.create({
        data: {
          schoolId: authCtx.schoolId,
          guardianId: id,
          tokenHash,
          invitedBy: authCtx.userId,
          expiresAt: new Date(now.getTime() + GUARDIAN_INVITATION_TTL_MS),
        },
      });

      const updated = await db.guardian.update({
        where: { id },
        data: { portalInvitedAt: now },
        select: { portalInvitedAt: true },
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianInviteResend,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { email: redactEmail(existing.email), revokedPrevious: count },
        },
      });

      const school = await db.school.findUniqueOrThrow({
        where: { id: authCtx.schoolId },
        select: { name: true, smsSenderId: true, smsSenderStatus: true },
      });

      await this.paidNotifications?.queueEventInTransaction(
        db, authCtx.schoolId, "messaging.guardian-invitation", invitation.id, [id],
      );

      return {
        invitationId: invitation.id,
        portalInvitedAt: updated.portalInvitedAt as Date,
        email: existing.email,
        phone: existing.phone,
        firstName: existing.firstName,
        schoolName: school.name,
        smsSender: smsSenderFor(school),
        replaced: count > 0,
      };
    });

    const acceptUrl = parentSiteUrl(await schoolSlugOf(authCtx.schoolId), `/invitations/${rawToken}`);

    await this.deliverInvitation({
      schoolId: authCtx.schoolId, invitationId: result.invitationId,
      schoolName: result.schoolName,
      smsSender: result.smsSender,
      firstName: result.firstName,
      email: result.email,
      phone: result.phone,
      acceptUrl,
    });

    return {
      guardianId: id,
      portalInvitedAt: result.portalInvitedAt,
      acceptUrl,
      replaced: result.replaced,
    };
  }

  // ----------------------------------------------------------------------
  // revokeInvite — POST /guardians/:id/invite/revoke (2026-09-16).
  //
  // Cancels the live invitation WITHOUT issuing another: the case where the
  // email address was wrong, or the person should not have been invited. The
  // token stops resolving immediately, enforced in SQL by
  // auth_resolve_guardian_invitation_by_token_hash's own WHERE clause, so a
  // link already sitting in somebody's inbox is dead rather than merely
  // superseded.
  //
  // Revoking does NOT touch a guardian who already accepted: their access is
  // a password, not a token, and pretending otherwise would be the false
  // safety control the student-portal design (D26) warns about. Removing a
  // guardian's access is DELETE /guardians/:id or unlinking the student.
  // ----------------------------------------------------------------------
  async revokeInvite(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<RevokeGuardianInviteResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true, email: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");

      const now = new Date();
      const { count } = await db.guardianInvitation.updateMany({
        where: { guardianId: id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (count === 0) {
        throw new ConflictError(
          "NO_PENDING_INVITATION",
          "This guardian has no pending invitation to cancel.",
        );
      }

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianInviteRevoke,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { email: redactEmail(existing.email), revoked: count },
        },
      });

      return { guardianId: id, revokedAt: now };
    });
  }


  // Parent QA 2026-12-19 — staff send a password-reset email to an ACTIVE
  // parent who cannot get in. Before this the only answer staff could give
  // was "reset it yourself from the sign-in page", a dead end when the
  // parent is standing in the office. The link goes only to the parent's
  // inbox: it is never returned here, never shown in the staff UI, and any
  // earlier unused reset link is burned so exactly one is live.
  async sendPasswordReset(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<SendGuardianPasswordResetResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const prepared = await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true, firstName: true, email: true, passwordHash: true, portalDisabledAt: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");
      if (!existing.email) {
        throw new ValidationError("GUARDIAN_HAS_NO_EMAIL", "This guardian has no email on file. Add one before sending a password reset.");
      }
      if (existing.portalDisabledAt !== null) {
        throw new ConflictError("GUARDIAN_PORTAL_DISABLED", "Portal access is switched off for this guardian. Turn it back on first.");
      }
      if (existing.passwordHash === null) {
        throw new ConflictError("GUARDIAN_NOT_ACTIVE", "This guardian has not set up portal access yet. Send an invitation instead.");
      }
      const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { name: true } });
      const now = new Date();
      await db.guardianPasswordResetToken.updateMany({
        where: { guardianId: id, usedAt: null },
        data: { usedAt: now },
      });
      const rawToken = crypto.randomBytes(32).toString("base64url");
      await db.guardianPasswordResetToken.create({
        data: {
          schoolId: authCtx.schoolId,
          guardianId: id,
          tokenHash: crypto.createHash("sha256").update(rawToken).digest("hex"),
          expiresAt: new Date(now.getTime() + GUARDIAN_PASSWORD_RESET_TTL_MS),
        },
      });
      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianPasswordResetSend,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: { email: redactEmail(existing.email) },
        },
      });
      return { email: existing.email, firstName: existing.firstName, schoolName: school.name, rawToken, sentAt: now };
    });

    const resetUrl = parentSiteUrl(await schoolSlugOf(authCtx.schoolId), `/reset-password/${prepared.rawToken}`);
    try {
      await this.email.send({
        to: prepared.email,
        purpose: "guardian-password-reset",
        schoolName: prepared.schoolName,
        subject: `Reset your ${prepared.schoolName} parent portal password`,
        html: `<p>Hi ${prepared.firstName},</p><p>${prepared.schoolName} asked us to send you a link to reset your parent portal password.</p><p>This link expires in 1 hour and can only be used once.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you did not expect this, you can safely ignore this email — your password will not change.</p>`,
      });
    } catch (err) {
      this.logger.warn(`Guardian password-reset email failed for ${redactEmail(prepared.email)}: ${String(err)}`);
    }
    return { guardianId: id, sentAt: prepared.sentAt };
  }

  // 2026-10-02 — the school's lever to switch a parent's portal access off.
  //
  // Before this, a school had no way to cut off a parent centrally: clearing
  // the password stopped future sign-ins but left a live session running for
  // up to 30 days (docs/deferred.md, "Guardian is_active / central
  // revocation"). Deactivation shuts every door a parent has, in one
  // transaction:
  //
  //   - portal_disabled_at — the authoritative switch. GuardianAuthGuard
  //     re-reads it on every request, and the login and password-reset
  //     lookups exclude the account in SQL.
  //   - live sessions deleted — so web and app sessions end at once, not on
  //     their next request (the guard would refuse that anyway).
  //   - live invitations revoked — a link already in an inbox goes dead.
  //   - unused password-reset tokens burned — a reset email sent BEFORE this
  //     must not set a password after it.
  //   - push device tokens deleted — a cut-off parent stops receiving pushes.
  //
  // Deliberately NOT touched: the password (so reactivating needs no new
  // invitation), the guardian's contact details and student links (they are
  // still the child's contact, and SMS alerts are about the child, not the
  // account), and the CHILD's own portal account, which the school governs
  // through the student's status.
  //
  // Same permission and role gate as revokeInvite: what is being authorised
  // is "may issue or withdraw portal access for a parent".
  async deactivatePortal(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<GuardianPortalAccessResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true, email: true, portalDisabledAt: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");
      if (existing.portalDisabledAt !== null) {
        throw new ConflictError(
          "GUARDIAN_PORTAL_ALREADY_DISABLED",
          "Portal access is already switched off for this guardian.",
        );
      }

      const now = new Date();
      await db.guardian.update({ where: { id }, data: { portalDisabledAt: now } });
      const sessions = await db.guardianSession.deleteMany({ where: { guardianId: id } });
      const invitations = await db.guardianInvitation.updateMany({
        where: { guardianId: id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      const resets = await db.guardianPasswordResetToken.updateMany({
        where: { guardianId: id, usedAt: null },
        data: { usedAt: now },
      });
      const devices = await db.deviceToken.deleteMany({ where: { guardianId: id } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianPortalDeactivate,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          // Counts, so the record shows what was actually shut — and never a
          // token, a session id or an unredacted address.
          metadata: {
            email: redactEmail(existing.email),
            sessionsEnded: sessions.count,
            invitationsRevoked: invitations.count,
            resetLinksVoided: resets.count,
            devicesRemoved: devices.count,
          },
        },
      });

      return { guardianId: id, portalDisabledAt: now };
    });
  }

  // Turns portal access back on. Nothing else is restored, because nothing
  // else needs to be: the password was kept, so a parent who had access signs
  // in again with it, and one who was never invited is back to NOT_INVITED.
  // Sessions, invitations and reset links that deactivation ended stay ended.
  async reactivatePortal(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<GuardianPortalAccessResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true, email: true, portalDisabledAt: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");
      if (existing.portalDisabledAt === null) {
        throw new ConflictError(
          "GUARDIAN_PORTAL_NOT_DISABLED",
          "Portal access is not switched off for this guardian.",
        );
      }

      await db.guardian.update({ where: { id }, data: { portalDisabledAt: null } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianPortalReactivate,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            email: redactEmail(existing.email),
            disabledSince: existing.portalDisabledAt.toISOString(),
          },
        },
      });

      return { guardianId: id, portalDisabledAt: null };
    });
  }

  // Phase 4 / Slice 6 — best-effort email/SMS delivery of the invite link,
  // gated per-channel by the school's NotificationPreference. Runs after
  // the invitation row is already committed (see invite() above) — a send
  // failure here is logged, never thrown, and never rolls back the
  // invitation or removes acceptUrl from the response.
  private async deliverInvitation(params: {
    schoolId: string;
    invitationId: string;
    schoolName: string;
    // The school's approved SMS sender name, else undefined for SchoolKit's.
    smsSender: string | undefined;
    firstName: string;
    email: string | null;
    phone: string | null;
    acceptUrl: string;
  }): Promise<void> {
    // DELIBERATELY NOT ROUTED THROUGH NotificationDispatchService (Phase 6 /
    // Slice 5). Every other SMS in this codebase should prefer push under
    // D37; this one must not, for two independent reasons:
    //
    //   1. The recipient cannot have a push token. This message EXISTS to
    //      reach someone who has never signed in — no session has ever been
    //      issued to them, so no device has ever registered. notifyGuardian
    //      would find zero tokens and return SMS every time, so the call
    //      would be a query that can only have one answer.
    //   2. Even for a RE-invite of a guardian who does have the app, push is
    //      the wrong medium: the payload is a single-use accept URL, which is
    //      a credential, and D36 forbids putting one on a lockscreen. A push
    //      saying "you have an invitation" without the link would leave the
    //      parent unable to act on it.
    //
    // So the saving D37 buys does not apply here. Recorded rather than left
    // as an omission, because "the other SMS call site was wired and this one
    // was not" reads like something that was forgotten.
    const { email: emailEnabled, sms: smsEnabled } =
      await this.notificationPreferences.getEnabledChannels(params.schoolId);

    if (emailEnabled && params.email) {
      try {
        await this.email.send({
          to: params.email,
          purpose: "guardian-invitation",
          schoolName: params.schoolName,
          subject: `You're invited to ${params.schoolName}'s parent portal`,
          html: `<p>Hi ${params.firstName},</p><p>${params.schoolName} has invited you to the School Kit parent portal. Use the link below to set your password and log in — it expires in 7 days.</p><p><a href="${params.acceptUrl}">${params.acceptUrl}</a></p>`,
        });
      } catch (err) {
        this.logger.warn(
          `Guardian invite email failed for ${redactEmail(params.email)}: ${String(err)}`,
        );
      }
    }

    if (smsEnabled && params.phone && (await this.termii.legacyReadiness(params.schoolId, "GUARDIAN_INVITATION")).ready) {
      const normalized = normalizeNigerianPhone(params.phone);
      if (!normalized) {
        this.logger.warn(`Guardian invite SMS skipped — unrecognized phone format (${redactPhone(params.phone)})`);
      } else {
        try {
          await this.termii.sendSms(
            normalized,
            `${params.schoolName}: You've been invited to the parent portal. Set your password: ${params.acceptUrl}`,
            params.smsSender,
            { schoolId: params.schoolId, eventType: "GUARDIAN_INVITATION", eventId: params.invitationId },
          );
        } catch (err) {
          this.logger.warn(
            `Guardian invite SMS failed for ${redactPhone(params.phone)}: ${String(err)}`,
          );
        }
      }
    }
  }

  // ----------------------------------------------------------------------
  // delete — hard-delete, gated on no links. Spec: "hard-delete only if no
  // StudentGuardian rows" (docs/modules/phase-1.md line 751). The Cascade
  // onDelete on student_guardians is defence-in-depth in case the spec ever
  // softens; today the explicit guard is the only allowed path.
  // ----------------------------------------------------------------------
  async delete(
    authCtx: AuthContext,
    id: string,
    reqCtx: RequestContext,
  ): Promise<void> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.guardian.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) throw new NotFoundError("Guardian not found.");

      const linkCount = await db.studentGuardian.count({
        where: { guardianId: id },
      });
      if (linkCount > 0) {
        throw new ConflictError(
          "GUARDIAN_HAS_LINKS",
          "Cannot delete a guardian who is still linked to one or more students. Unlink first.",
        );
      }

      await db.guardian.delete({ where: { id } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.guardianDelete,
          entityType: "guardian",
          entityId: id,
          ipAddress: reqCtx.ipAddress,
          metadata: {},
        },
      });
    });
  }

  // ----------------------------------------------------------------------
  // linkExisting — POST /students/:studentId/guardians.
  //
  // Pre-checks the student exists (RLS would otherwise turn a foreign-key
  // P2003 into a confusing 500 — explicit 404 is friendlier). Pre-checks
  // the guardian too for symmetry. Then, inside the SAME withTenant
  // transaction:
  //   1. demote any existing isPrimary link if input.isPrimary === true
  //   2. create the new link (P2002 → GUARDIAN_ALREADY_LINKED)
  //   3. write the audit row
  // All three either commit together or roll back together because
  // withTenant wraps its callback in $transaction.
  // ----------------------------------------------------------------------
  async linkExisting(
    authCtx: AuthContext,
    studentId: string,
    input: LinkExistingGuardianInput,
    reqCtx: RequestContext,
  ): Promise<CreateStudentGuardianLinkResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findUnique({
        where: { id: studentId },
        select: { id: true },
      });
      if (!student) throw new NotFoundError("Student not found.");

      const guardian = await db.guardian.findUnique({
        where: { id: input.guardianId },
        select: GUARDIAN_SELECT,
      });
      if (!guardian) throw new NotFoundError("Guardian not found.");

      const isPrimary = input.isPrimary ?? false;
      const canPickup = input.canPickup ?? true;

      if (isPrimary) {
        await demoteOtherPrimaries(db, studentId);
      }

      let link;
      try {
        link = await db.studentGuardian.create({
          data: {
            schoolId: authCtx.schoolId,
            studentId,
            guardianId: input.guardianId,
            isPrimary,
            canPickup,
          },
          select: LINK_SELECT,
        });
      } catch (e) {
        throw mapStudentGuardianLinkUniqueViolation(e);
      }

      await writeLinkCreateAudit(db, authCtx, reqCtx, link);

      return {
        link: toLinkDto(link),
        guardian: toGuardianDto(guardian),
        createdGuardian: false,
      };
    });
  }

  // ----------------------------------------------------------------------
  // createAndLink — POST /students/:studentId/guardians/new.
  //
  // Same transactional discipline as linkExisting; just creates the
  // Guardian first. If the student doesn't exist, the Guardian insert is
  // rolled back too (NotFoundError thrown BEFORE the insert).
  // ----------------------------------------------------------------------
  async createAndLink(
    authCtx: AuthContext,
    studentId: string,
    input: CreateAndLinkGuardianInput,
    reqCtx: RequestContext,
  ): Promise<CreateStudentGuardianLinkResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const student = await db.student.findUnique({
        where: { id: studentId },
        select: { id: true },
      });
      if (!student) throw new NotFoundError("Student not found.");

      const { isPrimary: isPrimaryIn, canPickup: canPickupIn, ...guardianInput } = input;
      const isPrimary = isPrimaryIn ?? false;
      const canPickup = canPickupIn ?? true;

      let guardian;
      try {
        guardian = await db.guardian.create({
          data: guardianCreateData(authCtx.schoolId, guardianInput),
          select: GUARDIAN_SELECT,
        });
      } catch (e) {
        throw mapGuardianEmailUniqueViolation(e);
      }

      await writeGuardianCreateAudit(db, authCtx, reqCtx, guardian.id, guardian.relationship);

      if (isPrimary) {
        await demoteOtherPrimaries(db, studentId);
      }

      const link = await db.studentGuardian.create({
        data: {
          schoolId: authCtx.schoolId,
          studentId,
          guardianId: guardian.id,
          isPrimary,
          canPickup,
        },
        select: LINK_SELECT,
      });

      await writeLinkCreateAudit(db, authCtx, reqCtx, link);

      return {
        link: toLinkDto(link),
        guardian: toGuardianDto(guardian),
        createdGuardian: true,
      };
    });
  }

  // ----------------------------------------------------------------------
  // updateLink — PATCH /student-guardians/:id. Toggle isPrimary / canPickup.
  // ----------------------------------------------------------------------
  async updateLink(
    authCtx: AuthContext,
    linkId: string,
    input: UpdateStudentGuardianLinkInput,
    reqCtx: RequestContext,
  ): Promise<CreateStudentGuardianLinkResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.studentGuardian.findUnique({
        where: { id: linkId },
        select: { id: true, studentId: true },
      });
      if (!existing) throw new NotFoundError("Student-guardian link not found.");

      // If promoting to primary, demote siblings BEFORE the update so the
      // updated row stays primary even if Postgres ever re-orders writes.
      if (input.isPrimary === true) {
        await demoteOtherPrimaries(db, existing.studentId, linkId);
      }

      const data: Prisma.StudentGuardianUpdateInput = {};
      if (input.isPrimary !== undefined) data.isPrimary = input.isPrimary;
      if (input.canPickup !== undefined) data.canPickup = input.canPickup;

      const link = await db.studentGuardian.update({
        where: { id: linkId },
        data,
        select: LINK_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.linkUpdate,
          entityType: "student-guardian",
          entityId: linkId,
          ipAddress: reqCtx.ipAddress,
          metadata: { changed: Object.keys(data) },
        },
      });

      const guardian = await db.guardian.findUnique({
        where: { id: link.guardianId },
        select: GUARDIAN_SELECT,
      });
      // Guardian must exist — the FK guarantees it. If somehow it's gone
      // under us, fall through to a generic NotFound rather than a crash.
      if (!guardian) throw new NotFoundError("Guardian not found.");

      return {
        link: toLinkDto(link),
        guardian: toGuardianDto(guardian),
        createdGuardian: false,
      };
    });
  }

  // ----------------------------------------------------------------------
  // unlink — DELETE /student-guardians/:id. Guardian row preserved.
  // ----------------------------------------------------------------------
  async unlink(
    authCtx: AuthContext,
    linkId: string,
    reqCtx: RequestContext,
  ): Promise<void> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.studentGuardian.findUnique({
        where: { id: linkId },
        select: { id: true, studentId: true, guardianId: true },
      });
      if (!existing) throw new NotFoundError("Student-guardian link not found.");

      await db.studentGuardian.delete({ where: { id: linkId } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: AUDIT.linkDelete,
          entityType: "student-guardian",
          entityId: linkId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            studentId: existing.studentId,
            guardianId: existing.guardianId,
          },
        },
      });
    });
  }
}

// -------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------

// The portal status as a database filter (2026-09-16), so the roster can list
// "parents who have not been invited" across every page rather than within
// one. Each branch is deriveGuardianPortalStatus's rule restated in Prisma,
// in the same precedence order — see its header for why the order matters.
// guardians.service.spec.ts ("portalStatus filter matches the derived status
// for every guardian") fails if the two ever disagree. DEACTIVATED comes first
// there, so every other branch here requires portalDisabledAt: null.
export function portalStatusWhere(
  status: GuardianPortalStatusDto,
  now: Date,
): Prisma.GuardianWhereInput {
  const live: Prisma.GuardianInvitationWhereInput = {
    acceptedAt: null,
    revokedAt: null,
    expiresAt: { gt: now },
  };
  const lapsed: Prisma.GuardianInvitationWhereInput = {
    acceptedAt: null,
    revokedAt: null,
    expiresAt: { lte: now },
  };
  switch (status) {
    case "DEACTIVATED":
      return { portalDisabledAt: { not: null } };
    case "NO_EMAIL":
      return { portalDisabledAt: null, email: null };
    case "ACTIVE":
      return { portalDisabledAt: null, email: { not: null }, passwordHash: { not: null } };
    case "INVITED":
      return {
        portalDisabledAt: null,
        email: { not: null },
        passwordHash: null,
        invitations: { some: live },
      };
    case "EXPIRED":
      return {
        portalDisabledAt: null,
        email: { not: null },
        passwordHash: null,
        invitations: { none: live, some: lapsed },
      };
    case "NOT_INVITED":
      return {
        portalDisabledAt: null,
        email: { not: null },
        passwordHash: null,
        AND: [{ invitations: { none: live } }, { invitations: { none: lapsed } }],
      };
  }
}

export const GUARDIAN_SELECT = {
  id: true,
  // Portal facts (2026-09-16). passwordHash is selected ONLY to derive the
  // hasPassword boolean in toGuardianDto — it never reaches a DTO, a log or a
  // response. Same shape StudentAccessService already uses for the student
  // portal's status. The invitation rows carry no token, only the three
  // timestamps the status rules read.
  passwordHash: true,
  portalDisabledAt: true,
  invitations: { select: { acceptedAt: true, revokedAt: true, expiresAt: true } },
  firstName: true,
  lastName: true,
  relationship: true,
  phone: true,
  email: true,
  occupation: true,
  employer: true,
  address: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.GuardianSelect;

type GuardianRow = Prisma.GuardianGetPayload<{ select: typeof GUARDIAN_SELECT }>;

export function toGuardianDto(row: GuardianRow): GuardianDto {
  const portal = deriveGuardianPortalStatus({
    portalDisabled: row.portalDisabledAt !== null,
    hasEmail: row.email !== null,
    hasPassword: row.passwordHash !== null,
    invitations: row.invitations,
  });
  return {
    id: row.id,
    firstName: row.firstName,
    lastName: row.lastName,
    relationship: row.relationship,
    phone: row.phone,
    email: row.email,
    occupation: row.occupation,
    employer: row.employer,
    address: row.address,
    notes: row.notes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    portalStatus: portal.status,
    portalInvitationExpiresAt: portal.liveInvitationExpiresAt,
    portalDisabledAt: row.portalDisabledAt,
  };
}

const LINK_SELECT = {
  id: true,
  studentId: true,
  guardianId: true,
  isPrimary: true,
  canPickup: true,
  createdAt: true,
} satisfies Prisma.StudentGuardianSelect;

type LinkRow = Prisma.StudentGuardianGetPayload<{ select: typeof LINK_SELECT }>;

function toLinkDto(row: LinkRow) {
  return {
    id: row.id,
    studentId: row.studentId,
    guardianId: row.guardianId,
    isPrimary: row.isPrimary,
    canPickup: row.canPickup,
    createdAt: row.createdAt,
  };
}

function guardianCreateData(
  schoolId: string,
  input: Omit<CreateGuardianInput, never>,
): Prisma.GuardianCreateInput {
  return {
    schoolId,
    firstName: input.firstName,
    lastName: input.lastName,
    relationship: input.relationship,
    phone: input.phone,
    email: input.email ?? null,
    occupation: input.occupation ?? null,
    employer: input.employer ?? null,
    address: input.address ?? null,
    notes: input.notes ?? null,
  } as unknown as Prisma.GuardianCreateInput;
}

// Demote any other isPrimary=true links for this student. Used by both
// linkExisting (when input.isPrimary=true) and updateLink (when promoting
// a sibling). Runs inside the caller's withTenant transaction so the
// promote + demote land atomically.
async function demoteOtherPrimaries(
  db: import("@school-kit/db").PrismaClient,
  studentId: string,
  exceptLinkId?: string,
): Promise<void> {
  await db.studentGuardian.updateMany({
    where: {
      studentId,
      isPrimary: true,
      ...(exceptLinkId ? { NOT: { id: exceptLinkId } } : {}),
    },
    data: { isPrimary: false },
  });
}

async function writeGuardianCreateAudit(
  db: import("@school-kit/db").PrismaClient,
  authCtx: AuthContext,
  reqCtx: RequestContext,
  guardianId: string,
  relationship: string,
): Promise<void> {
  await db.auditLog.create({
    data: {
      schoolId: authCtx.schoolId,
      userId: authCtx.userId,
      action: AUDIT.guardianCreate,
      entityType: "guardian",
      entityId: guardianId,
      ipAddress: reqCtx.ipAddress,
      // Relationship is an enum bucket (FATHER/MOTHER/…) — not identifying.
      // First/last/phone/email/address/occupation/employer DO NOT belong
      // here; the redactor would mask them anyway, but the rule is to keep
      // PII out of audit metadata at the source.
      metadata: { relationship },
    },
  });
}

async function writeLinkCreateAudit(
  db: import("@school-kit/db").PrismaClient,
  authCtx: AuthContext,
  reqCtx: RequestContext,
  link: LinkRow,
): Promise<void> {
  await db.auditLog.create({
    data: {
      schoolId: authCtx.schoolId,
      userId: authCtx.userId,
      action: AUDIT.linkCreate,
      entityType: "student-guardian",
      entityId: link.id,
      ipAddress: reqCtx.ipAddress,
      // IDs and bool flags only — no PII. Spec audit shape.
      metadata: {
        studentId: link.studentId,
        guardianId: link.guardianId,
        isPrimary: link.isPrimary,
        canPickup: link.canPickup,
      },
    },
  });
}

// guardians has one unique constraint: (school_id, email) — added Phase 4 /
// Slice 2 for portal login (schema.prisma ~line 571), after create()/update()/
// createAndLink() were already written assuming Guardian had none. Same
// single-constraint discriminator reasoning as mapStudentGuardianLinkUnique
// Violation below: school_id is fixed per-call, so any P2002 here is
// unambiguously "this email is already used by another guardian at this
// school." Without this mapping the raw PrismaClientKnownRequestError falls
// through HttpExceptionFilter's catch-all branch as a generic 500 — this is
// the fix for the "unexpected error" report when creating a guardian whose
// email collides with an existing one at the same school.
function mapGuardianEmailUniqueViolation(e: unknown): unknown {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return new ConflictError(
      "GUARDIAN_EMAIL_ALREADY_EXISTS",
      "A guardian with this email already exists at this school.",
    );
  }
  return e;
}

// student_guardians has one unique constraint: (student_id, guardian_id).
// The (only) P2002 from a link create is "this guardian is already linked to
// this student". RLS hides the constraint name (see CLAUDE.md "RLS hides
// constraint name on uniqueness errors") but the single-constraint shape
// makes the discriminator unambiguous, same as slice 4's admission-number
// helper. The multi-constraint err.meta.target inspection stays deferred
// until a slice actually adds a model with two uniques.
function mapStudentGuardianLinkUniqueViolation(e: unknown): unknown {
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return new ConflictError(
      "GUARDIAN_ALREADY_LINKED",
      "This guardian is already linked to this student.",
    );
  }
  return e;
}

// ----------------------------------------------------------------------
// linkOrCreatePrimaryGuardianInTx — Phase 9 / CP7.2's Admit
// (docs/modules/phase-9.md §16 CP7-D5), inside the caller's transaction.
//
// A guardian's email is unique per school, so a parent who is already a
// guardian here (a sibling's) is LINKED, never duplicated: matching their
// email, case-insensitively, is what keeps Admit from failing on the unique
// email. Otherwise a new guardian is created. Either way the link is primary,
// since a newly created student has no other. Same audit rows as
// createAndLink / linkExisting. The CALLER checks the role.
// ----------------------------------------------------------------------
export async function linkOrCreatePrimaryGuardianInTx(
  db: import("@school-kit/db").PrismaClient,
  authCtx: Pick<AuthContext, "schoolId" | "userId">,
  studentId: string,
  input: Pick<CreateGuardianInput, "firstName" | "lastName" | "relationship" | "phone" | "address"> & { email: string },
  reqCtx: RequestContext,
): Promise<{ guardianId: string; linkedExisting: boolean }> {
  const existing = await db.guardian.findFirst({
    where: { schoolId: authCtx.schoolId, email: { equals: input.email, mode: "insensitive" } },
    select: { id: true },
  });
  let guardianId: string;
  if (existing) {
    guardianId = existing.id;
  } else {
    let guardian;
    try {
      guardian = await db.guardian.create({
        data: guardianCreateData(authCtx.schoolId, { ...input, address: input.address ?? null }),
        select: { id: true, relationship: true },
      });
    } catch (e) {
      throw mapGuardianEmailUniqueViolation(e);
    }
    await writeGuardianCreateAudit(db, authCtx as AuthContext, reqCtx, guardian.id, guardian.relationship);
    guardianId = guardian.id;
  }
  await demoteOtherPrimaries(db, studentId);
  let link;
  try {
    link = await db.studentGuardian.create({
      data: { schoolId: authCtx.schoolId, studentId, guardianId, isPrimary: true, canPickup: true },
      select: LINK_SELECT,
    });
  } catch (e) {
    throw mapStudentGuardianLinkUniqueViolation(e);
  }
  await writeLinkCreateAudit(db, authCtx as AuthContext, reqCtx, link);
  return { guardianId, linkedExisting: Boolean(existing) };
}
