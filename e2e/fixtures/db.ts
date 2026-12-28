import * as crypto from "node:crypto";

import { withTenant } from "@school-kit/db";

// Seed a `roleKey='teacher'` Invitation row directly through the tenant client.
//
// WHY THE DB AND NOT AN API CALL — the documented cp4 divergence:
//   The cp4 brief asks for inviteAndAcceptTeacher to create the invitation via
//   `POST /users/invite` with roleKey='teacher'. That endpoint does not exist
//   in that shape: in Phase 0 it is admin-only and hardcodes `roleKey:"admin"`
//   (apps/api/src/modules/users/users.service.ts). The only API paths that mint
//   a teacher invitation today are the async bulk-teacher CSV import (BullMQ
//   worker — too heavy and flake-prone to drive from an E2E setup step) and the
//   slice-13 RBAC rollup (not yet built). The cp4 brief explicitly sanctions
//   "fetch the invitation directly from the DB" as an acceptable approach, so
//   we seed the row here and let the REAL public accept flow
//   (GET/POST /invitations/:token) + REAL login do everything else.
//
//   The accept handler (apps/api/src/modules/invitations/invitations.service.ts)
//   is role-generic — it grants whatever `role_key` the invitation row carries.
//   So a seeded teacher invitation, once accepted through the UI, produces a
//   genuine teacher: real password, real session, real `teacher` role grant.
//   The ONLY synthetic step is the row insert; when a teacher-invite API lands
//   in slice 13, swap this one function for that call — the accept half of
//   inviteAndAcceptTeacher is already production-faithful and stays untouched.
//
// The insert goes through withTenant (RLS sets app.current_school_id) exactly
// as the real UsersService.invite does — same INSERT policy, same columns.

const INVITATION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days, matching the API.

export interface SeededInvitation {
  rawToken: string;
  acceptPath: string; // relative to the web baseURL, e.g. /invitations/<token>
}

export async function seedTeacherInvitation(opts: {
  schoolId: string;
  invitedByUserId: string;
  email: string;
  firstName: string;
  lastName: string;
  // Defaults to teacher. The admin-gradebook e2e also seeds a bursar, to prove
  // a role without score permissions is refused.
  roleKey?: "teacher" | "bursar" | "health_officer" | "librarian" | "storekeeper";
}): Promise<SeededInvitation> {
  // Same token construction the API uses: a 32-byte base64url secret is the
  // bearer; only its SHA-256 hash is stored. The raw token goes in the URL.
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto
    .createHash("sha256")
    .update(rawToken)
    .digest("hex");
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

  await withTenant(opts.schoolId, async (db) => {
    await db.invitation.create({
      data: {
        schoolId: opts.schoolId,
        email: opts.email,
        firstName: opts.firstName,
        lastName: opts.lastName,
        roleKey: opts.roleKey ?? "teacher",
        tokenHash,
        invitedBy: opts.invitedByUserId,
        expiresAt,
      },
    });
  });

  return { rawToken, acceptPath: `/invitations/${rawToken}` };
}

// Phase 9 / CP6.2 — move a library loan's due date into the past, so a test can
// return a late book. The API refuses a due date in the past by design, so the
// one synthetic step is this update, through the tenant client like the seed
// above; the return, the fine and the charge are all the real API's.
export async function backdateLibraryLoan(schoolId: string, loanId: string, daysAgo: number): Promise<void> {
  const due = new Date(Date.now() + 60 * 60 * 1000); // Lagos is UTC+1
  due.setUTCDate(due.getUTCDate() - daysAgo);
  await withTenant(schoolId, (db) =>
    db.libraryLoan.update({ where: { id: loanId }, data: { dueOn: new Date(`${due.toISOString().slice(0, 10)}T00:00:00.000Z`) } }),
  );
}

/**
 * Gives a staff account the password "oldpass123", which meets only the older
 * Phase 0 rules (a letter and a digit), as an account from before the stronger
 * rules would have. The hash is precomputed (e2e has no argon2 of its own): an
 * argon2id string carries its own salt and settings, so it verifies anywhere.
 */
export const OLD_RULES_PASSWORD = "oldpass123";
const OLD_RULES_HASH = "$argon2id$v=19$m=65536,p=4,t=3$PiO6VWy9iPqkeDQNfOTryg$6G0mcG2D1SIUlorneBC5Rz0zUY9LRHhrNhv4GG49gZY";

export async function setOldRulesPassword(schoolId: string, userId: string): Promise<void> {
  await withTenant(schoolId, (db) => db.user.update({ where: { id: userId }, data: { passwordHash: OLD_RULES_HASH } }));
}

// HR core is entitled on paid plans (or a pioneer feature-switch grant).
// Fresh e2e schools are FREE, so HR specs seed a paid plan directly.
export async function setSchoolPlan(schoolId: string, plan: string): Promise<void> {
  await withTenant(schoolId, async (tx) => {
    await tx.school.update({ where: { id: schoolId }, data: { plan: plan as never } });
  });
}

// Student portal QA (2026-12-29): give a fictional student a known portal
// password so the signed-in student screens can be swept. Reuses the
// precomputed argon2 hash above (e2e has no argon2 of its own); the
// invitation/accept half is covered by the student-portal API specs.
export const STUDENT_PORTAL_PASSWORD = OLD_RULES_PASSWORD;

export async function setStudentPortalPassword(schoolId: string, studentId: string): Promise<void> {
  await withTenant(schoolId, (db) =>
    db.student.update({
      where: { id: studentId },
      data: { passwordHash: OLD_RULES_HASH, activatedAt: new Date() },
    }),
  );
}
