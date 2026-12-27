import * as crypto from "node:crypto";
import { Injectable } from "@nestjs/common";

import { Prisma, basePrisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  GoneError,
  InternalError,
  NotFoundError,
  UnauthorizedError,
  STAFF_SALARY_SET_AUDIT_ACTION,
  validateInviteAppointmentRoleKeys,
  type AcceptInvitationInput,
  type AcceptInvitationResponse,
  type PublicInvitationDto,
} from "@school-kit/types";

import * as password from "../../common/auth/password";
import { createSession } from "../../common/auth/sessions";
import { redactEmail } from "../../common/redact";
import { USER_RESPONSE_SELECT } from "../auth/auth.service";

const ACCEPT_AUDIT_ACTION = "invitation.accept";

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

interface ExistingAccountRow {
  user_id: string;
  school_id: string;
  password_hash: string;
  is_active: boolean;
  access_version: number;
}

interface ResolveInvitationRow {
  invitation_id: string;
  school_id: string;
  email: string | null;
  role_key: string;
  first_name: string | null;
  last_name: string | null;
  invited_by: string;
  expires_at: Date;
  accepted_at: Date | null;
}

@Injectable()
export class InvitationsService {
  // GET /invitations/:token — PUBLIC. Returns minimal data for the accept
  // page. Same status mapping as accept: 404 for unknown, 410 for expired
  // or already-accepted. We surface "already accepted" rather than 404 so
  // the UI can show a useful "this link has already been used" message
  // instead of a generic not-found.
  async getByToken(rawToken: string): Promise<PublicInvitationDto> {
    const row = await this.resolveOrThrow(rawToken);

    // schools is not under RLS, so we can read directly via basePrisma.
    const school = await basePrisma.school.findUnique({
      where: { id: row.school_id },
      select: { name: true, slug: true },
    });
    if (!school) {
      // Invitation references a school that no longer exists — treat as gone.
      throw new GoneError(
        "INVITATION_ALREADY_ACCEPTED",
        "This invitation is no longer valid.",
      );
    }

    // Inviter name is RLS-scoped — must go through withTenant.
    const inviter = await withTenant(row.school_id, (db) =>
      db.user.findUnique({
        where: { id: row.invited_by },
        select: { firstName: true, lastName: true },
      }),
    );
    const invitedByName = inviter
      ? `${inviter.firstName} ${inviter.lastName}`.trim()
      : "An administrator";

    // Extra duties promised alongside the main role, so the accept page
    // shows the whole offer ("Teacher + Exam Officer"). Stored keys are
    // deduped for display; accept revalidates them strictly.
    const invitationRow = await withTenant(row.school_id, (db) =>
      db.invitation.findUnique({
        where: { id: row.invitation_id },
        select: { appointmentRoleKeys: true },
      }),
    );

    // Does this email already hold a SchoolKit account (at any school)?
    // The accept page must then ask for the EXISTING password and say a
    // separate membership for this school will be attached — asking for a
    // new password is what produced the unexpected-error dead end.
    const existing = row.email ? await this.lookupExistingAccounts(row.email) : [];

    return {
      schoolName: school.name,
      schoolSlug: school.slug,
      roleKey: row.role_key,
      appointmentRoleKeys: [...new Set(invitationRow?.appointmentRoleKeys ?? [])],
      email: row.email ?? "",
      firstName: row.first_name,
      lastName: row.last_name,
      invitedByName,
      expiresAt: row.expires_at,
      existingAccount: existing.length > 0,
      context: "STAFF",
    };
  }

  // POST /invitations/:token/accept — PUBLIC.
  //
  // The whole "claim → create user → assign role → audit" sequence runs
  // inside one withTenant() (which is itself a Prisma $transaction). The
  // claim step is `UPDATE ... WHERE acceptedAt IS NULL`; if the affected
  // row count is not 1 we throw, the transaction rolls back, and the
  // invitation is back to its pre-call state. The user row, the role grant,
  // and the audit row therefore either all commit OR none do — there is no
  // path where an invitation ends up marked accepted without a corresponding
  // user being created.
  //
  // The session is minted OUTSIDE this transaction (after commit), for the
  // same reason auth.service.signupOwner mints its session outside the
  // school-creation tx: a failure to mint a session is not a failure to
  // accept the invitation; the user can log in normally.
  async accept(
    rawToken: string,
    input: AcceptInvitationInput,
    ctx: RequestContext,
  ): Promise<AcceptInvitationResponse> {
    const row = await this.resolveOrThrow(rawToken);

    // Existing account? (2026-12-27 urgent fix.) A person may already hold
    // a membership at another school — e.g. a platform admin invited as a
    // teacher. The old flow checked for collisions inside
    // withTenant(invitedSchool), where FORCE RLS hides other schools'
    // users, then INSERT collided with the global email unique index and
    // surfaced as an unexpected error. Now: verify the submitted password
    // against the existing account(s) BEFORE claiming the invitation, so
    // a wrong password is a clear error and the invitation stays usable.
    // A verified existing account gets a SEPARATE membership for this
    // school (own roles/session/context; platform-admin flag never
    // copied, guardian identity never merged).
    const existing = row.email ? await this.lookupExistingAccounts(row.email) : [];
    let verifiedExisting: ExistingAccountRow | null = null;
    if (existing.length > 0) {
      for (const candidate of existing) {
        const ok = await password
          .verifyPassword(candidate.password_hash, input.password)
          .catch(() => false);
        if (ok && candidate.is_active) {
          // Prefer a membership already at this school (attach roles to it).
          if (!verifiedExisting || candidate.school_id === row.school_id) {
            verifiedExisting = candidate;
          }
          if (candidate.school_id === row.school_id) break;
        }
      }
      if (!verifiedExisting) {
        throw new UnauthorizedError(
          "EXISTING_ACCOUNT_PASSWORD_MISMATCH",
          "An account with this email already exists. Enter your existing SchoolKit password to attach this invitation to that account. The invitation has not been used.",
        );
      }
    }

    const passwordHash = verifiedExisting
      ? verifiedExisting.password_hash
      : await password.hashPassword(input.password);

    let created;
    try {
      created = await withTenant(row.school_id, async (db) => {
      // 1. Atomic claim. updateMany returns { count }, no throw on miss.
      //    The WHERE clause includes `acceptedAt: null`, so a concurrent
      //    accept that already flipped it to a timestamp will produce count=0
      //    here. Race-safe: Postgres locks the row during UPDATE.
      const claim = await db.invitation.updateMany({
        where: { id: row.invitation_id, acceptedAt: null },
        data: { acceptedAt: new Date() },
      });
      if (claim.count !== 1) {
        // Either another request beat us to it, or the row's gone. Either
        // way, GoneError with the already-accepted code is honest.
        throw new GoneError(
          "INVITATION_ALREADY_ACCEPTED",
          "This invitation has already been used.",
        );
      }

      // 2. Resolve the membership this acceptance lands on.
      //    - Verified existing account already at THIS school: attach the
      //      invited role(s) to that membership (name corrected to what
      //      they just confirmed; password unchanged).
      //    - Verified existing account at another school, or brand-new
      //      invitee: create a membership row for this school. For an
      //      existing account the password hash is carried over, so the
      //      same password signs in — then login asks which school.
      //    An unverified same-school collision (e.g. an account with no
      //    password set, invisible to the login lookup) is a clear
      //    conflict, never a unique-violation 500.
      const sameSchool = row.email
        ? await db.user.findFirst({
            where: { email: row.email },
            select: { id: true },
          })
        : null;
      let user;
      if (sameSchool && verifiedExisting?.school_id === row.school_id && sameSchool.id === verifiedExisting.user_id) {
        user = await db.user.update({
          where: { id: sameSchool.id },
          data: {
            firstName: input.firstName,
            lastName: input.lastName,
            emailVerified: true,
          },
          select: USER_RESPONSE_SELECT,
        });
      } else if (sameSchool) {
        throw new ConflictError(
          "EMAIL_TAKEN",
          "A user with that email already exists in this school. Sign in with that account, or ask an administrator to check the existing user.",
        );
      } else {
        // emailVerified=true because accepting the invitation proves the
        // invitee controls the email it was sent to.
        user = await db.user.create({
          data: {
            schoolId: row.school_id,
            email: row.email,
            firstName: input.firstName,
            lastName: input.lastName,
            passwordHash,
            emailVerified: row.email !== null,
          },
          select: USER_RESPONSE_SELECT,
        });
      }

      // 4. Assign the admin role. Look up the system role via basePrisma
      //    because roles has no RLS (system roles are shared across tenants;
      //    we filter by schoolId IS NULL + isSystem=true).
      const role = await basePrisma.role.findFirst({
        where: { schoolId: null, key: row.role_key, isSystem: true },
        select: { id: true },
      });
      if (!role) {
        // Seed bug — the role the invitation references doesn't exist.
        // Throw inside the tx so the whole accept rolls back.
        throw new InternalError(
          `System role '${row.role_key}' is not seeded. Run pnpm db:seed.`,
        );
      }
      const heldRole = await db.userRole.findFirst({
        where: { userId: user.id, roleId: role.id },
        select: { userId: true },
      });
      if (!heldRole) {
        await db.userRole.create({
          data: { userId: user.id, roleId: role.id },
        });
      }

      // Sprint 3 (#626): appointment roles ride on the invitation and are
      // granted alongside the main role in this same transaction — never
      // instead of it. Read by id under the school GUC, like
      // pendingMonthlyGross below; the token resolver's return shape is
      // unchanged. STRICT: an unknown/corrupt key, or a valid key whose
      // system role is not seeded, fails the whole accept (tx rolls back,
      // invitation stays usable once the seed/data is fixed). Silently
      // dropping a promised duty — while the audit claimed it was
      // granted — is exactly the failure this replaces.
      const invitationRow = await db.invitation.findUnique({
        where: { id: row.invitation_id },
        select: { appointmentRoleKeys: true },
      });
      const validated = validateInviteAppointmentRoleKeys(
        invitationRow?.appointmentRoleKeys ?? [],
      );
      if (!validated.ok) {
        throw new InternalError(
          `Invitation appointment roles are invalid (${validated.code}): ${validated.message}`,
        );
      }
      const appointmentKeys = validated.keys;
      const grantedAppointmentKeys: string[] = [];
      if (appointmentKeys.length > 0) {
        const appointmentRoles = await basePrisma.role.findMany({
          where: { schoolId: null, isSystem: true, key: { in: appointmentKeys } },
          select: { id: true, key: true },
        });
        const roleByKey = new Map(appointmentRoles.map((r) => [r.key, r]));
        const missing = appointmentKeys.filter((k) => !roleByKey.has(k));
        if (missing.length > 0) {
          throw new InternalError(
            `System role(s) ${missing.map((k) => `'${k}'`).join(", ")} are not seeded. Run pnpm db:seed.`,
          );
        }
        for (const key of appointmentKeys) {
          const roleId = roleByKey.get(key)!.id;
          const held = await db.userRole.findFirst({
            where: { userId: user.id, roleId },
            select: { userId: true },
          });
          if (!held) {
            await db.userRole.create({ data: { userId: user.id, roleId } });
          }
          grantedAppointmentKeys.push(key);
        }
      }

      // 5. Audit row. Same direct-write pattern as auth.service: belongs
      //    inside the tx so either we accepted-and-logged or did neither.
      await db.auditLog.create({
        data: {
          schoolId: row.school_id,
          userId: user.id,
          action: ACCEPT_AUDIT_ACTION,
          entityType: "invitation",
          entityId: row.invitation_id,
          ipAddress: ctx.ipAddress,
          metadata: {
            email: row.email ? redactEmail(row.email) : null,
            invitedBy: row.invited_by,
            roleKey: row.role_key,
            // Only what was actually granted, never merely promised.
            appointmentRoleKeys: grantedAppointmentKeys,
            context: "STAFF",
            attachedExistingAccount: verifiedExisting !== null,
          },
        },
      });

      // 6. A salary typed on the invite form (2026-10-19) becomes the staff
      //    member's saved salary, which payroll prefills from. Read by id
      //    under the school's GUC: the token resolver's return shape is left
      //    alone. Audited as the inviter's act, which it was.
      const pending = await db.invitation.findUnique({
        where: { id: row.invitation_id },
        select: { pendingMonthlyGross: true },
      });
      const existingSalary = pending?.pendingMonthlyGross
        ? await db.staffSalary.findFirst({ where: { userId: user.id }, select: { id: true } })
        : null;
      if (pending?.pendingMonthlyGross && !existingSalary) {
        await db.staffSalary.create({
          data: {
            schoolId: row.school_id,
            userId: user.id,
            monthlyGross: pending.pendingMonthlyGross,
            updatedBy: row.invited_by,
          },
        });
        await db.auditLog.create({
          data: {
            schoolId: row.school_id,
            userId: row.invited_by,
            action: STAFF_SALARY_SET_AUDIT_ACTION,
            entityType: "user",
            entityId: user.id,
            ipAddress: ctx.ipAddress,
            metadata: { source: "invitation", invitationId: row.invitation_id, monthlyGross: pending.pendingMonthlyGross },
          },
        });
      }

        return { user, schoolId: row.school_id, attachedExistingAccount: verifiedExisting !== null };
      });
    } catch (e) {
      // A race (concurrent accept/signup with the same email at this
      // school) must be a clear conflict, never an unexpected error.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        throw new ConflictError(
          "EMAIL_TAKEN",
          "A user with that email already exists in this school. Sign in with that account, or ask an administrator to check the existing user.",
        );
      }
      throw e;
    }

    // Session minted post-commit. See method-level comment for the rationale.
    const { rawToken: bearerToken } = await createSession(created.schoolId, created.user.id, ctx);

    // schools has no RLS — read via basePrisma. Same shape contract as
    // SignupOwnerResponse / LoginResponse so the client can treat all three
    // identically.
    const school = await basePrisma.school.findUniqueOrThrow({
      where: { id: created.schoolId },
      select: SCHOOL_RESPONSE_SELECT,
    });

    return {
      user: created.user,
      school,
      token: bearerToken,
      context: "STAFF",
      attachedExistingAccount: created.attachedExistingAccount,
    };
  }

  // Every staff membership holding this email, across schools, via the
  // existing SECURITY DEFINER login lookup (no new function). Rows with
  // no password set are invisible here by design; the same-school
  // collision check in accept() covers that case with a clear error.
  private async lookupExistingAccounts(email: string): Promise<ExistingAccountRow[]> {
    return basePrisma.$queryRaw<ExistingAccountRow[]>`
      SELECT * FROM auth_lookup_user_for_login(${email})
    `;
  }

  // Shared lookup: hash the raw token, call the SECURITY DEFINER function,
  // and apply the three status checks (404 / 410 expired / 410 accepted)
  // every public invitation endpoint runs at its entry.
  private async resolveOrThrow(rawToken: string): Promise<ResolveInvitationRow> {
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const rows = await basePrisma.$queryRaw<ResolveInvitationRow[]>`
      SELECT * FROM auth_resolve_invitation_by_token_hash(${tokenHash})
    `;
    const row = rows[0];
    if (!row) {
      throw new NotFoundError("Invitation not found.");
    }
    // Order matters: already-accepted takes precedence over expired so a
    // user who already accepted their invitation but comes back after it
    // would have expired sees the more useful "already used" message.
    if (row.accepted_at !== null) {
      throw new GoneError(
        "INVITATION_ALREADY_ACCEPTED",
        "This invitation has already been used.",
      );
    }
    if (row.expires_at.getTime() <= Date.now()) {
      throw new GoneError(
        "INVITATION_EXPIRED",
        "This invitation has expired. Ask for a new one.",
      );
    }
    return row;
  }
}

// USER_RESPONSE_SELECT imported from auth.service (was a local duplicate
// here, drifted the moment tourCompletedAt was added there but not here —
// see git history around 2026-08-01 for the fix). Single source of truth
// now, so the response from accept stays identical to login/signup by
// construction, not by two comments promising to keep two copies in sync.

const SCHOOL_RESPONSE_SELECT = {
  id: true,
  name: true,
  slug: true,
  motto: true,
  logoUrl: true,
  address: true,
  phone: true,
  email: true,
  primaryColor: true,
  status: true,
  onboardingStep: true,
  ndprConsent: true,
  ndprConsentAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SchoolSelect;
