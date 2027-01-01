import * as crypto from "node:crypto";

import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type Redis from "ioredis";

import { Prisma, applySchoolDefaults, basePrisma, withTenant } from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  GoneError,
  InternalError,
  meetsPasswordPolicy,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  type AuthMeRoleDto,
  type ForgotPasswordInput,
  type ForgotPasswordResponse,
  type LoginInput,
  type LoginResponse,
  type StaffMobileChallengeInput,
  type StaffMobileLoginInput,
  type StaffSessionListResponse,
  type AddSchoolInput,
  type BranchesEntitlementDto,
  type SwitchSchoolInput,
  type SwitchSchoolResponse,
  type MeResponse,
  type PlanStatusDto,
  PLAN_LABELS,
  isPioneerActive,
  type ResetPasswordInput,
  type ResetPasswordResponse,
  type SignupOwnerInput,
  type SignupOwnerResponse,
  type TotpChallengeInput,
  type TotpConfirmInput,
  type TotpDisableInput,
  type TotpSetupResponseDto,
  type TotpStatusDto,
  financeVisibilityPermissions,
  SCHOOL_CONSENT_VERSION,
  CORE_SCHOOL_MODULES,
  readSchoolModulePreferences,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { financeVisibilityFor } from "../../common/auth/finance-visibility.js";
import { EmailService } from "../../common/email/email.service.js";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";
// Indirect through password.ts so tests can spy on hashPassword / verifyPassword.
// The argon2 package's CJS exports are non-configurable.
import * as password from "../../common/auth/password";
import { createSession } from "../../common/auth/sessions";
import { revokeUserSessionCache } from "../../common/auth/session-cache.js";
import { LoginLockoutService, lockoutIdentity } from "../../common/auth/login-lockout.js";
import { redactEmail } from "../../common/redact";
import { portalBaseUrl } from "../../common/portal-url";
import { generateUniqueSchoolSlug } from "../../common/slug/school-slug.js";
import { FeatureSwitchesService } from "../../common/features/feature-switches.service";
import { schoolEntitlement } from "../../common/plans/entitlement.js";
import { currentPlanEnforcement } from "../../common/plans/plan-limits.js";
import { TotpService } from "./totp.service.js";
import { deliverWelcomeEmail } from "./welcome-email.js";
import { SUPPORT_SETUP_PERMISSIONS } from "../../common/auth/support-access";
import { publicSiteUrls } from "../../common/school-site-url.js";
import { staffSiteUrl } from "../../common/school-site-url";
import { signInSchoolScope } from "../../common/slug/school-code.js";
import { schoolSlugOf } from "../../common/slug/school-slug-of.js";

const SIGNUP_AUDIT_ACTION = "auth.signup_owner";
const LOGIN_AUDIT_ACTION = "auth.login";
const LOGIN_2FA_AUDIT_ACTION = "auth.login_2fa";
const MOBILE_LOGIN_AUDIT_ACTION = "auth.mobile_login";
const SESSION_REVOKED_AUDIT_ACTION = "auth.session_revoked";
const LOGOUT_AUDIT_ACTION = "auth.logout";
const SCHOOL_SWITCH_AUDIT_ACTION = "auth.school_switched";
const SCHOOL_ADDED_AUDIT_ACTION = "auth.school_added";
const TOTP_ENABLE_AUDIT_ACTION = "auth.2fa.enable";
const TOTP_DISABLE_AUDIT_ACTION = "auth.2fa.disable";
const PASSWORD_RESET_REQUESTED_AUDIT_ACTION = "auth.password_reset_requested";
const PASSWORD_UPDATE_REQUIRED_AUDIT_ACTION = "auth.password_update_required";
const PASSWORD_RESET_AUDIT_ACTION = "auth.password_reset";

const CHALLENGE_TTL_SECONDS = 300;
const CHALLENGE_KEY_PREFIX = "2fa:challenge:";
const STAFF_MOBILE_TTL_MAX_HOURS = 168;

function staffMobileTtlMs(): number {
  const configured = Number(process.env.STAFF_MOBILE_SESSION_TTL_HOURS ?? STAFF_MOBILE_TTL_MAX_HOURS);
  const hours = Number.isFinite(configured)
    ? Math.min(Math.max(Math.floor(configured), 1), STAFF_MOBILE_TTL_MAX_HOURS)
    : STAFF_MOBILE_TTL_MAX_HOURS;
  return hours * 60 * 60 * 1000;
}

// Explicit override for signupOwner's $transaction below — Prisma's
// interactive-transaction default is 5000ms. Production incident
// 2026-08-02/03: that transaction runs ~12 sequential round-trips (school/
// user/role creation, class-level + class-arm + subject-catalogue +
// grading-scheme + grading-component + grade-boundary seeding, audit log),
// and real Neon latency (not the near-zero round-trip time of local Docker
// Postgres) pushed elapsed time to 5172ms — 172ms over the default —
// failing every signup with a 500 for ~2 hours before this fix. Prisma's
// own error message recommends exactly this remedy. 20s is generous
// headroom against Neon cold-start latency (CLAUDE.md's "Neon's 5-minute
// autosuspend" note) without holding a bootstrap-only, low-frequency
// transaction open dangerously long — signup has no concurrent writers to
// a brand-new school's rows to block.
const SIGNUP_TRANSACTION_TIMEOUT_MS = 20_000;

// Short-lived by design — much shorter than the 7-day invitation TTL.
// Industry-standard reasoning: a reset link is issued to prove control of an
// inbox RIGHT NOW, not "at some point this week"; a long-lived link sitting
// unused in an inbox is a bigger compromise window than a short one that
// just gets re-requested if missed.
const PASSWORD_RESET_TTL_MS = 1000 * 60 * 60; // 1 hour
// Sign-in that finds an old-rules password: the person is at the screen now.
const PASSWORD_UPDATE_TTL_MS = 1000 * 60 * 15;

// Fixed argon2id hash used as a target when login is attempted against an
// unknown email or a user without a password_hash. Verifying against it
// keeps total response time on the same order as a real verification, so
// an attacker cannot enumerate accounts by latency.
//
// Lazily generated on first miss (cached for the process lifetime). The
// plaintext is arbitrary and never used for anything but priming the cache.
// Exposed via getDummyVerifyHash() rather than a top-level await because
// the API compiles to CommonJS where top-level await is unavailable.
let dummyVerifyHash: string | null = null;
async function getDummyVerifyHash(): Promise<string> {
  if (!dummyVerifyHash) {
    dummyVerifyHash = await password.hashPassword("dummy-login-target");
  }
  return dummyVerifyHash;
}

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

interface LookupUserForLoginRow {
  user_id: string;
  school_id: string;
  password_hash: string;
  is_active: boolean;
  access_version: number;
}

interface LookupUserForPasswordResetRow {
  user_id: string;
  school_id: string;
  is_active: boolean;
}

interface ResolvePasswordResetTokenRow {
  reset_id: string;
  user_id: string;
  school_id: string;
  expires_at: Date;
  used_at: Date | null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  // Default parameters allow `new AuthService()` in integration tests that
  // bypass the DI container. In production NestJS resolves both via DI:
  // TotpService/EmailService from providers, REDIS_AUTH_CLIENT from
  // RedisAuthModule. Tests that call 2FA/password-reset methods receive real
  // objects; tests that only call signup/login get the cheap defaults and
  // never touch the Redis/email paths.
  constructor(
    private readonly totpService: TotpService = new TotpService(),
    @Inject(REDIS_AUTH_CLIENT) private readonly redis: Redis = null as unknown as Redis,
    private readonly email: EmailService = null as unknown as EmailService,
    // Branches entitlement (paid / pioneer grant). @Optional() and an
    // internally-built default, deliberately NOT a FeatureSwitchesModule
    // import in AuthModule: that module's factory injects ConfigService,
    // and controller specs that build AuthModule without ConfigModule
    // then cannot construct the app at all. The default resolver reads
    // FEATURES_DISABLED from the process env, same as ConfigService
    // would; tests may pass their own.
    @Optional() switches?: FeatureSwitchesService,
  ) {
    this.switches = switches ?? new FeatureSwitchesService(new ConfigService(process.env));
  }

  private readonly switches: FeatureSwitchesService;

  // Creates: School → User → UserRole (owner) → AuditLog in a single
  // transaction. Then mints a session row outside the tx and returns the
  // raw bearer token to the client (the token hash is what we persist).
  //
  // Atomicity: every row that belongs to "this new tenant exists" either all
  // commits or all rolls back. The session is intentionally outside that
  // boundary — failing to mint a session is not failing to create the
  // account; the user can log in. (See ADR-001 in docs/DECISIONS.md.)
  async signupOwner(
    input: SignupOwnerInput,
    ctx: RequestContext,
    options?: { allowExistingIdentity?: boolean },
  ): Promise<SignupOwnerResponse> {
    // Pre-check email + phone uniqueness via a SECURITY DEFINER function.
    // We do this BEFORE hashing the password so the cheap rejection path
    // stays cheap. `users` is under FORCE RLS, which means a P2002 from
    // INSERT comes back with `target: null` and "Unique constraint failed
    // on the (not available)" — Postgres deliberately hides which field
    // collided. Without this pre-check we cannot tell email-taken from
    // phone-taken. See migration 20260515000000_add_signup_uniqueness_function.
    // allowExistingIdentity is only for addSchool below: the same
    // administrator creating a second school (branch) with the same
    // email/phone. Public signup always runs the uniqueness check —
    // that refusal is exactly why a branch cannot be created signed-out.
    if (!options?.allowExistingIdentity) {
      await this.assertEmailAndPhoneAvailable(input.ownerEmail, input.ownerPhone);
    }

    // schoolSlug is optional on the wire (2026-08-12 — the signup form no
    // longer asks for it; see signup-owner.dto.ts for why). Derive it from
    // the school name when absent, using the same generator platform-admin
    // provisioning uses so both paths produce the same slug for the same
    // name. Done BEFORE the password hash for the same "cheap rejection
    // stays cheap" reason the uniqueness pre-check above is.
    const schoolSlug = input.schoolSlug ?? (await generateUniqueSchoolSlug(input.schoolName));

    const passwordHash = await password.hashPassword(input.password);

    let created: {
      schoolId: string;
      userId: string;
      school: Prisma.SchoolGetPayload<{ select: typeof SCHOOL_RESPONSE_SELECT }>;
      user: Prisma.UserGetPayload<{ select: typeof USER_RESPONSE_SELECT }>;
    };

    try {
      // Explicit timeout override — see SIGNUP_TRANSACTION_TIMEOUT_MS above
      // for why the 5000ms Prisma default isn't enough here.
      created = await basePrisma.$transaction(async (tx) => {
        const school = await tx.school.create({
          data: {
            name: input.schoolName,
            slug: schoolSlug,
            ndprConsent: true,
            ndprConsentAt: new Date(),
            // The wording the owner ticked (docs/modules/data-protection.md);
            // who ticked it is stamped at setup step 4, once the user exists.
            ndprConsentVersion: SCHOOL_CONSENT_VERSION,
            // status, onboardingStep default per schema.
            // aiEnabled and smartImportEnabled are stated explicitly even
            // though they match the schema defaults. What a new school starts
            // with is a provisioning DECISION, not an incidental consequence
            // of a column default: since 2026-10-25 (owner's decision) every
            // school starts with AI and Smart Student Import ON. The
            // per-school kill switch is PATCH /platform-admin/schools/:id/ai.
            aiEnabled: true,
            smartImportEnabled: true,
            modulePreferences: { selected: CORE_SCHOOL_MODULES },
          },
          select: SCHOOL_RESPONSE_SELECT,
        });

        // From here on, every tenant-scoped INSERT must satisfy the policy's
        // WITH CHECK. Set the GUC inside the same tx so RLS sees the new
        // school's id as the current tenant.
        await tx.$executeRaw`SELECT set_config('app.current_school_id', ${school.id}, true)`;

        const user = await tx.user.create({
          data: {
            schoolId: school.id,
            firstName: input.ownerFirstName,
            lastName: input.ownerLastName,
            email: input.ownerEmail,
            phone: input.ownerPhone,
            passwordHash,
            // is_active, verification flags default per schema.
          },
          select: USER_RESPONSE_SELECT,
        });

        const ownerRole = await tx.role.findFirst({
          where: { schoolId: null, key: "owner", isSystem: true },
          select: { id: true },
        });
        if (!ownerRole) {
          // Configuration error — should be caught in CI via the integration
          // suite. If it happens in prod, fail loudly and roll back; do NOT
          // silently create a school without an owner role.
          throw new InternalError(
            "System role 'owner' is not seeded. Run `pnpm db:seed` against this database.",
          );
        }

        await tx.userRole.create({
          data: { userId: user.id, roleId: ownerRole.id },
        });

        // Seed the class levels, default arms, subject catalogue and grading
        // scheme/components/boundaries that make a brand-new school usable.
        //
        // Extracted to packages/db 2026-08-14 and shared with platform-admin
        // provisioning (PlatformAdminService.createSchool), which had been
        // creating schools WITHOUT any of this since 2026-08-07 — see that
        // file's header for the four schools it left unusable. Passing `tx`
        // directly, not withTenant: the GUC was set above on this same tx, and
        // a nested basePrisma.$transaction would hang. The 20s timeout this
        // transaction already carries is a precondition of the call, not an
        // incidental detail.
        await applySchoolDefaults(tx, school.id);

        // Audit entry written inline rather than queued through BullMQ. Two
        // reasons: (1) signup is the bootstrap event for the tenant — there
        // is no school_id yet when a queue worker would dequeue, so the
        // out-of-band write loses the atomicity we want here. (2) writing
        // inside the same tx as the school + user means we either record the
        // signup or we don't have a school at all — never an orphaned
        // user-without-audit-log. Once we have the audit interceptor for
        // post-auth mutations (Phase 0 Week 2), it queues via BullMQ; this
        // one signup write stays direct on purpose.
        await tx.auditLog.create({
          data: {
            schoolId: school.id,
            userId: user.id,
            action: SIGNUP_AUDIT_ACTION,
            entityType: "school",
            entityId: school.id,
            ipAddress: ctx.ipAddress,
            metadata: {
              schoolSlug: school.slug,
              ownerEmail: redactEmail(input.ownerEmail),
              // password / passwordHash / token are deliberately absent.
            },
          },
        });

        return {
          schoolId: school.id,
          userId: user.id,
          school,
          user,
        };
      }, { timeout: SIGNUP_TRANSACTION_TIMEOUT_MS });
    } catch (err) {
      throw translatePrismaError(err);
    }

    // The welcome email goes out now — the school and owner rows have
    // committed, and the owner is about to start the welcome questions.
    // Sending before those steps (not after them) means an owner who stops
    // halfway still has the setup steps and the way back in their inbox.
    // Best-effort: deliverWelcomeEmail never throws, so a mail failure
    // cannot fail a sign-up that already succeeded; the outcome rides back
    // in the response instead of being guessed at. A resubmitted sign-up
    // never reaches here again (EMAIL_TAKEN / PHONE_TAKEN above), and the
    // provider idempotency key is the school id, so there is no second
    // copy. See welcome-email.ts.
    const welcomeEmailDelivery = await deliverWelcomeEmail(this.email, {
      to: input.ownerEmail,
      ownerFirstName: input.ownerFirstName,
      schoolName: created.school.name,
      schoolId: created.schoolId,
      continueSetupUrl: staffSiteUrl(created.school.slug, "/onboarding"),
      guideUrl: staffSiteUrl(created.school.slug, "/help/guide"),
      signInUrl: staffSiteUrl(created.school.slug, "/login"),
    });

    // Session creation outside the school+user transaction (see method
    // comment for why). Goes through withTenant so the RLS policy on
    // `sessions` is satisfied.
    const { rawToken } = await createSession(created.schoolId, created.userId, ctx);

    return {
      user: created.user,
      school: created.school,
      token: rawToken,
      welcomeEmailDelivery,
    };
  }

  // Email + password authentication. Login is the most-attacked endpoint we
  // ship, so the implementation is paranoid by design:
  //   1. Email lookup via SECURITY DEFINER (RLS chicken-and-egg — see
  //      auth.guard.ts and migration 20260516000000).
  //   2. On a miss, argon2.verify against a fixed dummy hash anyway so total
  //      response time is on the same order as a real verification — no
  //      latency-based account enumeration.
  //   3. Wrong password, unknown email, and deactivated account all return
  //      the SAME generic INVALID_CREDENTIALS error.
  //   4. Rate limiting is deliberately deferred (see docs/deferred.md).
  async login(
    input: LoginInput | StaffMobileLoginInput,
    ctx: RequestContext,
    audience: "WEB" | "STAFF_MOBILE" = "WEB",
  ): Promise<LoginResponse> {
    const rows = await basePrisma.$queryRaw<LookupUserForLoginRow[]>`
      SELECT * FROM auth_lookup_user_for_login(${input.email})
    `;

    // One person may hold a separate staff membership (User row) at more
    // than one school (2026-12-27). Signed in at a school's own address:
    // only that school's membership is considered. Without a school code,
    // every membership whose password matches is a candidate — and if
    // more than one matches, NO session is minted: the person explicitly
    // chooses a school and resubmits with its code. Contexts never merge.
    const atThisSchool = await signInSchoolScope("schoolCode" in input ? input.schoolCode : undefined);
    const scoped = rows.filter((r) => atThisSchool(r.school_id));

    if (scoped.length === 0) {
      // Don't short-circuit — keep timing comparable to the row-found path.
      const dummy = rows[0]?.password_hash ?? (await getDummyVerifyHash());
      await password.verifyPassword(dummy, input.password).catch(() => false);
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    const matches: LookupUserForLoginRow[] = [];
    for (const candidate of scoped) {
      const ok = await password
        .verifyPassword(candidate.password_hash, input.password)
        .catch(() => false);
      // Deactivated memberships get the same generic refusal as a wrong
      // password; they simply never join the match set.
      if (ok && candidate.is_active) matches.push(candidate);
    }
    if (matches.length === 0) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    if (matches.length > 1) {
      const schools = await basePrisma.school.findMany({
        where: { id: { in: matches.map((m) => m.school_id) } },
        select: { id: true, name: true, slug: true },
        orderBy: { name: "asc" },
      });
      return {
        requiresTwoFactor: false,
        requiresSchoolSelection: true,
        memberships: schools.map((s) => ({
          schoolId: s.id,
          schoolName: s.name,
          schoolCode: s.slug,
        })),
      };
    }
    const row = matches[0]!;

    // Check 2FA after password + is_active pass — schoolId is available from
    // the SD function result so we can scope straight to withTenant.
    const [{ totpEnabled }, schoolAccess] = await Promise.all([
      withTenant(row.school_id, (db) => db.user.findUniqueOrThrow({
        where: { id: row.user_id }, select: { totpEnabled: true },
      })),
      basePrisma.school.findUniqueOrThrow({
        where: { id: row.school_id }, select: { staffMobileEnabled: true },
      }),
    ]);

    if (audience === "STAFF_MOBILE" && !schoolAccess.staffMobileEnabled) {
      throw new ForbiddenError("STAFF_MOBILE_DISABLED", "Staff mobile access is not enabled for this school.");
    }

    // A right password set under the older Phase 0 rules (2026-10-19): no
    // session. The person gets a single-use reset token instead and chooses a
    // password under today's rules. Checked only after the password matched,
    // so it tells nobody without the password anything about the account.
    // Before 2FA: they will meet the second factor when they sign in again.
    if (!meetsPasswordPolicy(input.password)) {
      const resetToken = await this.issuePasswordUpdateToken(row.school_id, row.user_id, ctx);
      return { requiresTwoFactor: false, passwordUpdateRequired: true, resetToken };
    }

    if (totpEnabled) {
      // Issue a single-use, short-lived challenge token instead of a session.
      // The client must POST this token + a TOTP code to /auth/2fa/challenge.
      const challengeToken = crypto.randomBytes(32).toString("base64url");
      const key = `${CHALLENGE_KEY_PREFIX}${challengeToken}`;
      await this.redis.set(
        key,
        JSON.stringify({
          userId: row.user_id,
          schoolId: row.school_id,
          accessVersion: row.access_version,
          audience,
          deviceId: "deviceId" in input ? input.deviceId : null,
          deviceName: "deviceName" in input ? input.deviceName : null,
        }),
        "EX",
        CHALLENGE_TTL_SECONDS,
      );
      return { requiresTwoFactor: true, challengeToken };
    }

    const { rawToken } = await createSession(row.school_id, row.user_id, ctx,
      audience === "STAFF_MOBILE" ? {
        clientType: "MOBILE",
        deviceId: (input as StaffMobileLoginInput).deviceId,
        deviceName: (input as StaffMobileLoginInput).deviceName,
        ttlMs: staffMobileTtlMs(),
        expectedAccessVersion: row.access_version,
      } : { expectedAccessVersion: row.access_version },
    );
    await this.clearReauthLockout(row.school_id, row.user_id);

    const user = await withTenant(row.school_id, async (db) => {
      // Touch lastLoginAt + read back the public-shape user payload.
      const updatedUser = await db.user.update({
        where: { id: row.user_id },
        data: { lastLoginAt: new Date() },
        select: USER_RESPONSE_SELECT,
      });

      // Audit row — direct write, mirroring signup. Moves to the BullMQ
      // queue when the audit interceptor lands (see docs/deferred.md).
      await db.auditLog.create({
        data: {
          schoolId: row.school_id,
          userId: row.user_id,
            action: audience === "STAFF_MOBILE" ? MOBILE_LOGIN_AUDIT_ACTION : LOGIN_AUDIT_ACTION,
          entityType: "user",
          entityId: row.user_id,
          ipAddress: ctx.ipAddress,
          metadata: {
            ownerEmail: redactEmail(input.email),
            userAgent: ctx.userAgent,
            context: "STAFF",
          },
        },
      });

      return updatedUser;
    });

    // schools has no RLS — read via basePrisma. Matches the pattern used in
    // auth.service.spec.ts and the signup happy-path assertion.
    const school = await basePrisma.school.findUniqueOrThrow({
      where: { id: row.school_id },
      select: SCHOOL_RESPONSE_SELECT,
    });

    return { requiresTwoFactor: false, user, school, token: rawToken };
  }

  /**
   * A password-reset token for someone who has just proved their password, so
   * that it can be replaced with one under today's rules. Same table and same
   * POST /auth/reset-password as forgot-password; shorter-lived, and returned
   * to the person instead of emailed.
   */
  private async issuePasswordUpdateToken(schoolId: string, userId: string, ctx: RequestContext): Promise<string> {
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    await withTenant(schoolId, async (db) => {
      await db.passwordResetToken.create({
        data: { schoolId, userId, tokenHash, expiresAt: new Date(Date.now() + PASSWORD_UPDATE_TTL_MS) },
      });
      await db.auditLog.create({
        data: {
          schoolId,
          userId,
          action: PASSWORD_UPDATE_REQUIRED_AUDIT_ACTION,
          entityType: "user",
          entityId: userId,
          ipAddress: ctx.ipAddress,
          metadata: { userAgent: ctx.userAgent },
        },
      });
    });
    return rawToken;
  }

  // Branches entitlement (2026-12-30, Voclain's call): free for pioneer
  // schools for now, a paying-school feature after the pioneer period.
  // Same rule as HR (common/plans/entitlement.ts): a paid plan or a
  // pioneer-active school is entitled automatically; a free-plan school
  // that is neither is entitled only while the operator has the manual
  // `branches` feature switch on for it (source "manual"). Ending pioneer
  // and turning that switch off ends the free ride — each school can
  // still be signed into directly, so nobody is locked out of their own
  // school, they just cannot use the one-administrator switcher /
  // add-another-school flow.
  async branchesEntitlement(schoolId: string): Promise<BranchesEntitlementDto> {
    return schoolEntitlement(
      () =>
        basePrisma.school.findUnique({
          where: { id: schoolId },
          select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true },
        }),
      this.switches,
      schoolId,
      "branches",
    );
  }

  async planStatus(schoolId: string): Promise<PlanStatusDto> {
    const s = await basePrisma.school.findUnique({ where: { id: schoolId },
      select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true, pioneerLockedPlan: true, pioneerLockedPricePerTermKobo: true } });
    const plan = s?.plan ?? "FREE";
    return { plan, label: PLAN_LABELS[plan], pioneerActive: s ? isPioneerActive(s) : false,
      pioneerGrantedAt: s?.pioneerGrantedAt?.toISOString() ?? null,
      pioneerEndsAt: s?.pioneerEndsAt?.toISOString() ?? null,
      pioneerLockedPlan: s?.pioneerLockedPlan ?? null,
      pioneerLockedPricePerTermKobo: s?.pioneerLockedPricePerTermKobo ?? null,
      enforcement: currentPlanEnforcement() };
  }
  private async assertBranchesEntitled(schoolIds: string[]): Promise<void> {
    for (const schoolId of schoolIds) {
      if ((await this.branchesEntitlement(schoolId)).entitled) return;
    }
    throw new ForbiddenError(
      "BRANCHES_NOT_ENTITLED",
      "Branches are available on paid plans and for pioneer schools. Upgrade the school plan or ask the platform team to enable the pioneer Branches grant.",
    );
  }

  // Switch the signed-in person to another school they belong to — the
  // branch/annex case: Cedar Grove Nursery & Primary and Cedar Grove
  // College are two separate schools (tenants), run by one administrator
  // who switches between them. Nothing merges: students, fees, staff and
  // results stay inside each school.
  //
  // Security: sharing an email across memberships is NOT proof of identity
  // for the other school (anyone can sign up a school using someone else's
  // email, unverified). So switching re-proves the TARGET school's own
  // password through the exact login path — including its 2FA challenge
  // and old-password update branch. Only when a session is actually
  // minted is the school-A session revoked, so a wrong password or an
  // unfinished 2FA leaves the person exactly where they were.
  async switchSchool(
    authCtx: AuthContext,
    input: SwitchSchoolInput,
    ctx: RequestContext,
  ): Promise<SwitchSchoolResponse> {
    if (authCtx.support) {
      throw new ForbiddenError(
        "SUPPORT_SESSION",
        "Support sessions cannot switch schools.",
      );
    }
    const current = await withTenant(authCtx.schoolId, (db) =>
      db.user.findUnique({
        where: { id: authCtx.userId },
        select: { email: true, isActive: true },
      }),
    );
    if (!current?.isActive || !current.email) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    // The target must be a different school this same email actively
    // belongs to. Anything else gets the generic refusal — this endpoint
    // must not become a way to probe which schools an email belongs to.
    const target = await basePrisma.school.findUnique({
      where: { slug: input.schoolCode },
      select: { id: true },
    });
    const rows = await basePrisma.$queryRaw<LookupUserForLoginRow[]>`
      SELECT * FROM auth_lookup_user_for_login(${current.email})
    `;
    const membership = target
      ? rows.find((r) => r.school_id === target.id && r.is_active)
      : undefined;
    if (!target || target.id === authCtx.schoolId || !membership) {
      // Keep timing comparable with a real password verification.
      await password
        .verifyPassword(membership?.password_hash ?? (await getDummyVerifyHash()), input.password)
        .catch(() => false);
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    // Paying/pioneer gate: either side entitled is enough, so a new
    // free branch can always switch back to the entitled school that
    // created it. Neither entitled = refused before any password work.
    await this.assertBranchesEntitled([authCtx.schoolId, target.id]);

    const result = await this.login(
      { email: current.email, password: input.password, schoolCode: input.schoolCode },
      ctx,
    );
    // School selection cannot happen with an explicit schoolCode; treat
    // it as a refusal rather than ever returning it from this endpoint.
    if ("requiresSchoolSelection" in result && result.requiresSchoolSelection) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    if (result.requiresTwoFactor || result.passwordUpdateRequired) {
      // No session minted yet (2FA / password update): stay signed in at
      // the current school until that finishes.
      return result;
    }

    await withTenant(target.id, async (db) => {
      await db.auditLog.create({
        data: {
          schoolId: target.id,
          userId: result.user.id,
          action: SCHOOL_SWITCH_AUDIT_ACTION,
          entityType: "user",
          entityId: result.user.id,
          ipAddress: ctx.ipAddress,
          metadata: { fromSchoolId: authCtx.schoolId, userAgent: ctx.userAgent },
        },
      });
    });
    // One live context at a time on this device: end the school-A session
    // (audited as logout there) now that school B's session exists.
    await this.logout(authCtx, ctx);
    return result;
  }

  // Create another school (branch) under the same administrator and
  // move this device into it. Public signup refuses an email that
  // already exists, so the second school is created signed-in instead:
  // owner-only, current school entitled (paid/pioneer — see
  // branchesEntitlement), current password re-proved. The new school
  // is its own tenant with its own password (may match), its own
  // onboarding, and nothing copied across. The previous school's
  // session is revoked once the new one exists, same as a switch.
  async addSchool(
    authCtx: AuthContext,
    input: AddSchoolInput,
    ctx: RequestContext,
  ): Promise<SignupOwnerResponse> {
    if (authCtx.support) {
      throw new ForbiddenError("SUPPORT_SESSION", "Support sessions cannot add schools.");
    }
    const current = await withTenant(authCtx.schoolId, async (db) => {
      const user = await db.user.findUnique({
        where: { id: authCtx.userId },
        select: {
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          isActive: true,
          passwordHash: true,
        },
      });
      const grants = await db.userRole.findMany({
        where: { userId: authCtx.userId },
        select: { role: { select: { key: true } } },
      });
      return { user, roleKeys: grants.map((g) => g.role.key) };
    });
    if (!current.user?.isActive || !current.user.email || !current.user.phone) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    if (!current.roleKeys.includes("owner")) {
      throw new ForbiddenError(
        "OWNER_ONLY",
        "Only the school owner can add another school.",
      );
    }
    await this.assertBranchesEntitled([authCtx.schoolId]);
    const passwordOk = current.user.passwordHash
      ? await password
          .verifyPassword(current.user.passwordHash, input.currentPassword)
          .catch(() => false)
      : false;
    if (!passwordOk) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    const created = await this.signupOwner(
      {
        schoolName: input.schoolName,
        ownerFirstName: current.user.firstName,
        ownerLastName: current.user.lastName,
        ownerEmail: current.user.email,
        ownerPhone: current.user.phone,
        password: input.password,
        ndprConsent: true as const,
      },
      ctx,
      { allowExistingIdentity: true },
    );

    await withTenant(created.school.id, async (db) => {
      await db.auditLog.create({
        data: {
          schoolId: created.school.id,
          userId: created.user.id,
          action: SCHOOL_ADDED_AUDIT_ACTION,
          entityType: "school",
          entityId: created.school.id,
          ipAddress: ctx.ipAddress,
          metadata: { fromSchoolId: authCtx.schoolId, userAgent: ctx.userAgent },
        },
      });
    });
    await this.logout(authCtx, ctx);
    return created;
  }

  async mobileLogin(input: StaffMobileLoginInput, ctx: RequestContext): Promise<LoginResponse> {
    return this.login(input, ctx, "STAFF_MOBILE");
  }

  // Completes a 2FA-gated login started by login(). The client submits the
  // challenge token it received + the current TOTP code. On a wrong code the
  // token is preserved in Redis so the user can retry within the 300 s TTL;
  // on a correct code the token is deleted (single-use) and a normal session
  // is issued. The per-endpoint throttle (5 attempts / 5 min) guards against
  // code enumeration.
  async loginWithChallenge(
    input: TotpChallengeInput | StaffMobileChallengeInput,
    ctx: RequestContext,
    expectedAudience: "WEB" | "STAFF_MOBILE" = "WEB",
  ): Promise<LoginResponse> {
    const key = `${CHALLENGE_KEY_PREFIX}${input.challengeToken}`;

    // GET without deleting: a wrong-code attempt must not consume the token
    // so the user can retry. The token is deleted explicitly below, only after
    // successful TOTP verification. The per-endpoint throttle is the
    // brute-force guard against code enumeration within the 300 s window.
    const raw = await this.redis.get(key);

    if (!raw) {
      // Timing-attack guard: run a dummy verifyCode so response time on a
      // missing/expired token stays comparable to a real wrong-code attempt
      // (which also goes through verifyCode). Without this, a timing oracle
      // could distinguish "token already used" from "code wrong".
      this.totpService.verifyCode("AAAAAAAAAAAAAAAAAAAAAAAAAAAA", "000000");
      throw new UnauthorizedError(
        "INVALID_2FA_CHALLENGE",
        "Challenge token is invalid or has expired.",
      );
    }

    const challenge = JSON.parse(raw) as {
      userId: string; schoolId: string; accessVersion?: number; audience?: "WEB" | "STAFF_MOBILE";
      deviceId?: string | null; deviceName?: string | null;
    };
    const { userId, schoolId } = challenge;
    if ((challenge.audience ?? "WEB") !== expectedAudience) {
      throw new UnauthorizedError("INVALID_2FA_CHALLENGE", "Challenge token is invalid or has expired.");
    }
    if (expectedAudience === "STAFF_MOBILE" &&
      (challenge.deviceId !== (input as StaffMobileChallengeInput).deviceId ||
       challenge.deviceName !== (input as StaffMobileChallengeInput).deviceName)) {
      throw new UnauthorizedError("INVALID_2FA_CHALLENGE", "Challenge token is invalid or has expired.");
    }
    if (expectedAudience === "STAFF_MOBILE") {
      const access = await basePrisma.school.findUniqueOrThrow({
        where: { id: schoolId }, select: { staffMobileEnabled: true },
      });
      if (!access.staffMobileEnabled) {
        throw new ForbiddenError("STAFF_MOBILE_DISABLED", "Staff mobile access is not enabled for this school.");
      }
    }

    // Re-check is_active + fetch the live totp_secret inside the challenge
    // window. The user could be deactivated during the 300s TTL.
    const tfaUser = await withTenant(schoolId, (db) =>
      db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { isActive: true, totpSecret: true },
      }),
    );

    if (!tfaUser.isActive) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    if (!tfaUser.totpSecret || !this.totpService.verifyCode(tfaUser.totpSecret, input.code)) {
      throw new UnauthorizedError("INVALID_2FA_CODE", "Verification code is incorrect.");
    }

    // Consume the challenge token now that the code is verified. This is the
    // single-use enforcement point — a replay attempt after a successful login
    // finds no key and receives INVALID_2FA_CHALLENGE.
    await this.redis.del(key);

    const { rawToken } = await createSession(schoolId, userId, ctx,
      expectedAudience === "STAFF_MOBILE" ? {
        clientType: "MOBILE",
        deviceId: challenge.deviceId ?? undefined,
        deviceName: challenge.deviceName ?? undefined,
        ttlMs: staffMobileTtlMs(),
        expectedAccessVersion: challenge.accessVersion,
      } : { expectedAccessVersion: challenge.accessVersion },
    );
    await this.clearReauthLockout(schoolId, userId);

    const user = await withTenant(schoolId, async (db) => {
      const updatedUser = await db.user.update({
        where: { id: userId },
        data: { lastLoginAt: new Date() },
        select: USER_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId,
          userId,
          action: expectedAudience === "STAFF_MOBILE" ? MOBILE_LOGIN_AUDIT_ACTION : LOGIN_2FA_AUDIT_ACTION,
          entityType: "user",
          entityId: userId,
          ipAddress: ctx.ipAddress,
          metadata: { userAgent: ctx.userAgent },
        },
      });

      return updatedUser;
    });

    const school = await basePrisma.school.findUniqueOrThrow({
      where: { id: schoolId },
      select: SCHOOL_RESPONSE_SELECT,
    });

    return { requiresTwoFactor: false, user, school, token: rawToken };
  }

  async mobileLoginWithChallenge(input: StaffMobileChallengeInput, ctx: RequestContext): Promise<LoginResponse> {
    return this.loginWithChallenge(input, ctx, "STAFF_MOBILE");
  }

  /**
   * A fresh full sign-in (password, plus 2FA where enabled) or a password
   * reset proves the person, so it clears any staff re-authentication
   * lockout. Without this, a stolen session could keep the legitimate
   * administrator locked out of high-risk confirmations. Best-effort: a
   * Redis failure here must not fail a sign-in that already succeeded.
   */
  private async clearReauthLockout(schoolId: string, userId: string): Promise<void> {
    if (!this.redis) return;
    await new LoginLockoutService(this.redis)
      .clear(lockoutIdentity("staff-reauth", schoolId, userId))
      .catch(() => undefined);
  }

  async listSessions(authCtx: AuthContext): Promise<StaffSessionListResponse> {
    const sessions = await withTenant(authCtx.schoolId, (db) => db.session.findMany({
      where: { userId: authCtx.userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { id: true, clientType: true, deviceName: true, createdAt: true, lastSeenAt: true, expiresAt: true },
    }));
    return { sessions: sessions.map((session) => ({ ...session, current: session.id === authCtx.sessionId })) };
  }

  async revokeSession(authCtx: AuthContext, sessionId: string, ctx: RequestContext): Promise<void> {
    const tokenHash = await withTenant(authCtx.schoolId, async (db) => {
      const target = await db.session.findFirst({
        where: { id: sessionId, userId: authCtx.userId }, select: { tokenHash: true },
      });
      if (!target) throw new NotFoundError("Session not found.");
      await db.session.delete({ where: { id: sessionId } });
      await db.auditLog.create({ data: {
        schoolId: authCtx.schoolId, userId: authCtx.userId,
        action: SESSION_REVOKED_AUDIT_ACTION, entityType: "session", entityId: sessionId,
        ipAddress: ctx.ipAddress, metadata: { userAgent: ctx.userAgent, self: sessionId === authCtx.sessionId },
      }});
      return target.tokenHash;
    });
    // Marker + delete: a concurrent request that resolved this session
    // before the delete must not repopulate the cache and resurrect it.
    await revokeUserSessionCache(this.redis, authCtx.userId, [tokenHash]);
  }

  // Deletes the session row matching the current bearer token and writes an
  // audit entry. Idempotent on the row delete (deleteMany returns count
  // rather than throwing on missing rows), so a double-logout from two tabs
  // does not 500 the second one — though the second request's AuthGuard
  // will have already rejected with INVALID_SESSION before reaching here.
  //
  // Session cache invalidation (2026-07-31): AuthGuard now caches resolved
  // sessions for 30s (session-cache.ts). Without an explicit DEL here, a
  // logged-out session's bearer token would keep authenticating from cache
  // for up to 30s — select the tokenHash BEFORE the delete (the row is
  // about to disappear) so we can clear its cache entry too.
  async logout(authCtx: AuthContext, reqCtx: RequestContext): Promise<void> {
    const tokenHash = await withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.session.findUnique({
        where: { id: authCtx.sessionId },
        select: { tokenHash: true },
      });

      await db.session.deleteMany({ where: { id: authCtx.sessionId } });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: LOGOUT_AUDIT_ACTION,
          entityType: "session",
          entityId: authCtx.sessionId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            userAgent: reqCtx.userAgent,
          },
        },
      });

      return existing?.tokenHash ?? null;
    });

    if (tokenHash) {
      await revokeUserSessionCache(this.redis, authCtx.userId, [tokenHash]);
    }
  }

  // POST /auth/forgot-password — PUBLIC. Issues a reset token if (and only
  // if) the email matches an active user, but ALWAYS returns the same
  // generic response either way — the account-enumeration guard here is
  // "the response never varies", same spirit as login()'s dummy-hash trick,
  // just applied to control flow instead of timing (no dummy-latency step:
  // unlike login, nothing here is comparing a caller-supplied secret, so the
  // stakes of a minor timing difference are much lower — see
  // auth_lookup_user_for_password_reset's migration header for the same
  // point made at the SQL layer).
  async forgotPassword(input: ForgotPasswordInput, ctx: RequestContext): Promise<ForgotPasswordResponse> {
    const GENERIC_RESPONSE: ForgotPasswordResponse = {
      message: "If an account exists for that email, we've sent password reset instructions.",
    };

    const rows = await basePrisma.$queryRaw<LookupUserForPasswordResetRow[]>`
      SELECT * FROM auth_lookup_user_for_password_reset(${input.email})
    `;

    // Unknown email or deactivated account: same non-committal response,
    // no token issued, no email sent. Asked at a school's own address:
    // only that school's membership. Without a school code, a person with
    // memberships at several schools gets one reset link per membership,
    // each naming its school — only the inbox owner ever sees them, and
    // resetting one membership never touches another.
    const atThisSchool = await signInSchoolScope(input.schoolCode);
    const targets = rows.filter((r) => r.is_active && atThisSchool(r.school_id));

    for (const row of targets) {
      const rawToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
      const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

      await withTenant(row.school_id, async (db) => {
        await db.passwordResetToken.create({
          data: {
            schoolId: row.school_id,
            userId: row.user_id,
            tokenHash,
            expiresAt,
          },
        });

        await db.auditLog.create({
          data: {
            schoolId: row.school_id,
            userId: row.user_id,
            action: PASSWORD_RESET_REQUESTED_AUDIT_ACTION,
            entityType: "user",
            entityId: row.user_id,
            ipAddress: ctx.ipAddress,
            metadata: {
              email: redactEmail(input.email),
              userAgent: ctx.userAgent,
              context: "STAFF",
            },
          },
        });
      });

      const school = await basePrisma.school.findUnique({
        where: { id: row.school_id },
        select: { name: true },
      });
      const resetUrl = staffSiteUrl(await schoolSlugOf(row.school_id), `/reset-password/${rawToken}`);
      this.logger.log(`[PASSWORD RESET] ${resetUrl}`);

      try {
        await this.email.send({
          to: input.email,
          purpose: "staff-password-reset",
          subject: "Reset your School Kit password",
          html: `<p>We received a request to reset your School Kit password${school ? ` for <strong>${school.name}</strong>` : ""}. This link expires in 1 hour and can only be used once.</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>If you didn't request this, you can safely ignore this email.</p>`,
        });
      } catch (err) {
        this.logger.warn(`Password reset email failed for ${redactEmail(input.email)}: ${String(err)}`);
      }
    }

    return GENERIC_RESPONSE;
  }

  // POST /auth/reset-password — PUBLIC. Validates the token, overwrites
  // passwordHash, invalidates every existing session for the user (a stale
  // session surviving a password reset would defeat the point of resetting
  // it — e.g. a stolen session on a shared computer), and returns a plain
  // success message.
  //
  // Deliberately does NOT auto-login (unlike InvitationsService.accept,
  // which effectively is "create user + log in"). Two reasons: (1) if the
  // account has 2FA enabled, silently issuing a session here would bypass
  // that second factor entirely — reset-password proves control of an
  // inbox, not control of the authenticator app, and those are not the same
  // guarantee login() makes. Re-implementing login()'s totpEnabled branch
  // here just to preserve it would duplicate that logic for no real UX win.
  // (2) forcing a fresh sign-in after a reset is the conventional pattern
  // (and arguably the more honest one: "your password changed, prove you
  // know the new one before we trust this device again").
  async resetPassword(input: ResetPasswordInput, ctx: RequestContext): Promise<ResetPasswordResponse> {
    const tokenHash = crypto.createHash("sha256").update(input.token).digest("hex");
    const rows = await basePrisma.$queryRaw<ResolvePasswordResetTokenRow[]>`
      SELECT * FROM auth_resolve_password_reset_token(${tokenHash})
    `;
    const row = rows[0];

    if (!row) {
      throw new NotFoundError("Password reset link not found.");
    }
    // Order matters, same rationale as InvitationsService.resolveOrThrow:
    // already-used takes precedence over expired so a user who already used
    // the link but comes back after it would also have expired sees the
    // more useful "already used" message.
    if (row.used_at !== null) {
      throw new GoneError(
        "PASSWORD_RESET_ALREADY_USED",
        "This password reset link has already been used.",
      );
    }
    if (row.expires_at.getTime() <= Date.now()) {
      throw new GoneError(
        "PASSWORD_RESET_EXPIRED",
        "This password reset link has expired. Request a new one.",
      );
    }

    const passwordHash = await password.hashPassword(input.password);

    const killedTokenHashes = await withTenant(row.school_id, async (db) => {
      // Atomic claim, same race-safe pattern as InvitationsService.accept —
      // updateMany's WHERE includes usedAt: null, so a concurrent reset
      // attempt that already claimed the token produces count=0 here.
      const claim = await db.passwordResetToken.updateMany({
        where: { id: row.reset_id, usedAt: null },
        data: { usedAt: new Date() },
      });
      if (claim.count !== 1) {
        throw new GoneError(
          "PASSWORD_RESET_ALREADY_USED",
          "This password reset link has already been used.",
        );
      }

      await db.user.update({
        where: { id: row.user_id },
        // Bump the credential epoch: a login that proved the OLD password
        // before this reset must not mint a session that survives it.
        data: { passwordHash, accessVersion: { increment: 1 } },
      });

      // Kill every existing session for this user — see method-level
      // comment for why this matters. Select tokenHashes BEFORE the delete
      // (the rows are about to disappear); the cache DEL itself happens
      // AFTER this transaction commits (see below), same pattern as
      // logout() — a Redis round-trip has no reason to extend how long this
      // Postgres transaction stays open.
      const killedSessions = await db.session.findMany({
        where: { userId: row.user_id },
        select: { tokenHash: true },
      });
      await db.session.deleteMany({ where: { userId: row.user_id } });

      await db.auditLog.create({
        data: {
          schoolId: row.school_id,
          userId: row.user_id,
          action: PASSWORD_RESET_AUDIT_ACTION,
          entityType: "user",
          entityId: row.user_id,
          ipAddress: ctx.ipAddress,
          metadata: { userAgent: ctx.userAgent },
        },
      });

      return killedSessions.map((s) => s.tokenHash);
    });

    // Without this, a stolen session on a shared computer would keep
    // authenticating from the 30s session cache (session-cache.ts) even
    // after the "kill all sessions" reset above — defeating the whole
    // point of that step.
    await revokeUserSessionCache(this.redis, row.user_id, killedTokenHashes);
    await this.clearReauthLockout(row.school_id, row.user_id);

    return { message: "Password reset. Please sign in with your new password." };
  }

  // Returns the authenticated user, their school, and their roles +
  // flattened permission set.
  //
  // The user re-fetch + role grants both go through withTenant because
  // `users` and `user_roles` are under FORCE ROW LEVEL SECURITY — even a
  // direct basePrisma findUnique returns no rows without the GUC set.
  //
  // The original "use basePrisma like the school re-fetch" plan turned out
  // to assume basePrisma could bypass RLS; it can't. The risk that plan was
  // hedging against (silent USER_INACTIVE from a tenant mismatch) is
  // structurally impossible here anyway: AuthContext.schoolId comes from
  // auth_resolve_session, which joins users→sessions, so the tenant we
  // scope to is always the one that owns this user.
  //
  // is_active is re-checked below as belt-and-braces against AuthContext
  // staleness, even though AuthGuard already rejected !is_active.
  async getMe(authCtx: AuthContext): Promise<MeResponse> {
    if (authCtx.support) {
      const school = await basePrisma.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: SCHOOL_RESPONSE_SELECT });
      const now = new Date();
      return {
        user: { id: authCtx.userId, schoolId: authCtx.schoolId, email: null, phone: null, firstName: "SchoolKit", lastName: "Support", isActive: true, emailVerified: true, phoneVerified: false, tourCompletedAt: now, createdAt: now, updatedAt: now },
        school: { ...school, bankName: null, bankAccountName: null, bankAccountNumber: null, bankDetailsEnabled: false, paystackSubaccountCode: null, paystackSplitCode: null, paystackPaymentsEnabled: false, resultWorkflowMode: school.resultWorkflowMode as "SIMPLE" | "CONTROLLED", modulePreferences: readSchoolModulePreferences(school.modulePreferences), paystackSubaccountBusinessName: null, portalUrl: portalBaseUrl(), siteUrls: publicSiteUrls(school.slug) },
        roles: [{ key: "support_setup", name: "SchoolKit Support (setup only)", permissions: [...SUPPORT_SETUP_PERMISSIONS] }],
        permissions: [...SUPPORT_SETUP_PERMISSIONS],
        supportAccess: { supportSessionId: authCtx.support.supportSessionId, schoolId: authCtx.schoolId, schoolName: school.name, scope: "SETUP", reason: authCtx.support.reason, expiresAt: authCtx.support.expiresAt },
        context: { kind: "STAFF", schoolId: authCtx.schoolId, schoolName: school.name },
        memberships: [{ schoolId: authCtx.schoolId, schoolName: school.name, schoolCode: school.slug, isCurrent: true }],
        branches: await this.branchesEntitlement(authCtx.schoolId),
        planStatus: await this.planStatus(authCtx.schoolId),
      };
    }
    type Grant = Prisma.UserRoleGetPayload<{ select: typeof ROLE_GRANT_SELECT }>;
    const { user, grants, financePermissions } = await withTenant(
      authCtx.schoolId,
      async (db) => {
        const u = await db.user.findUnique({
          where: { id: authCtx.userId },
          select: USER_RESPONSE_SELECT,
        });
        if (!u) return { user: null, grants: [] as Grant[], financePermissions: [] as string[] };
        const g = await db.userRole.findMany({
          where: { userId: authCtx.userId },
          select: ROLE_GRANT_SELECT,
        });
        // Finance visibility (2026-12-19): a grant's options add their
        // permission strings to the effective set so nav/buttons filter
        // correctly. Presentation only — PermissionsGuard re-checks the
        // option itself on every finance handler.
        const visibility = await financeVisibilityFor(db, {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          roleKeys: g.map((grant) => grant.role.key),
        });
        return {
          user: u,
          grants: g,
          financePermissions: financeVisibilityPermissions(visibility.explicitOptions),
        };
      },
    );

    if (!user || !user.isActive) {
      throw new UnauthorizedError("USER_INACTIVE", "Your account has been deactivated.");
    }

    // schools has no RLS — basePrisma read is fine.
    const school = await basePrisma.school.findUniqueOrThrow({
      where: { id: authCtx.schoolId },
      select: SCHOOL_RESPONSE_SELECT,
    });

    const roles: AuthMeRoleDto[] = grants.map((g) => ({
      key: g.role.key,
      name: g.role.name,
      permissions: coercePermissions(g.role.permissions),
    }));

    // Flatten + dedupe. `*` short-circuits — once present, that's the whole
    // effective permission set.
    const flat = new Set<string>();
    for (const r of roles) {
      for (const p of r.permissions) flat.add(p);
    }
    for (const p of financePermissions) flat.add(p);
    const permissions = flat.has("*") ? ["*"] : Array.from(flat).sort();

    // Explicit staff context + every membership this email holds, so the
    // UI banner always names the active school and the switcher is a
    // deliberate sign-in with the other school's code — never a merge.
    let memberships: MeResponse["memberships"] = [
      { schoolId: school.id, schoolName: school.name, schoolCode: school.slug, isCurrent: true },
    ];
    if (user.email) {
      const rows = await basePrisma.$queryRaw<LookupUserForLoginRow[]>`
        SELECT * FROM auth_lookup_user_for_login(${user.email})
      `;
      const active = rows.filter((r) => r.is_active);
      if (active.length > 1) {
        const schools = await basePrisma.school.findMany({
          where: { id: { in: active.map((r) => r.school_id) } },
          select: { id: true, name: true, slug: true },
          orderBy: { name: "asc" },
        });
        memberships = schools.map((s) => ({
          schoolId: s.id,
          schoolName: s.name,
          schoolCode: s.slug,
          isCurrent: s.id === authCtx.schoolId,
        }));
      }
    }

    // paystackSubaccountBusinessName is never persisted — only PATCH
    // /schools/me's own return populates it, right after a fresh verify.
    return {
      user,
      school: {
        ...school,
        resultWorkflowMode: school.resultWorkflowMode as "SIMPLE" | "CONTROLLED",
        modulePreferences: readSchoolModulePreferences(school.modulePreferences),
        paystackSubaccountBusinessName: null,
        // Server-derived, from the one shared helper. See SchoolMeDto.
        portalUrl: portalBaseUrl(),
        siteUrls: publicSiteUrls(school.slug),
      },
      roles,
      permissions,
      context: { kind: "STAFF", schoolId: school.id, schoolName: school.name },
      memberships,
      branches: await this.branchesEntitlement(school.id),
      planStatus: await this.planStatus(school.id),
    };
  }

  // Returns whether 2FA is currently enabled for the authenticated user.
  async getTwoFactorStatus(userId: string, schoolId: string): Promise<TotpStatusDto> {
    const user = await withTenant(schoolId, (db) =>
      db.user.findUniqueOrThrow({ where: { id: userId }, select: { totpEnabled: true } }),
    );
    return { enabled: user.totpEnabled };
  }

  // Generates a fresh TOTP secret, persists it as totp_pending_secret (not
  // totp_secret — 2FA is NOT active yet), and returns the otpauth:// URL
  // for QR display + the raw secret as text fallback. Calling setup again
  // overwrites any in-progress pending secret.
  async setupTwoFactor(userId: string, schoolId: string): Promise<TotpSetupResponseDto> {
    const secret = this.totpService.generateSecret();

    const user = await withTenant(schoolId, (db) =>
      db.user.update({
        where: { id: userId },
        data: { totpPendingSecret: secret },
        select: { email: true },
      }),
    );

    const otpAuthUrl = this.totpService.getOtpAuthUrl(secret, user.email ?? userId);
    return { otpAuthUrl, secret };
  }

  // Verifies the first TOTP code against totp_pending_secret. On success,
  // activates 2FA: totp_secret ← pending, totp_enabled ← true,
  // totp_pending_secret ← null. Writes an audit log.
  async confirmTwoFactor(
    userId: string,
    schoolId: string,
    input: TotpConfirmInput,
  ): Promise<void> {
    const user = await withTenant(schoolId, (db) =>
      db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { totpPendingSecret: true },
      }),
    );

    if (!user.totpPendingSecret) {
      throw new ValidationError("2FA setup has not been started. Call POST /auth/2fa/setup first.");
    }

    if (!this.totpService.verifyCode(user.totpPendingSecret, input.code)) {
      throw new UnauthorizedError("INVALID_2FA_CODE", "Verification code is incorrect.");
    }

    await withTenant(schoolId, async (db) => {
      await db.user.update({
        where: { id: userId },
        data: {
          totpSecret: user.totpPendingSecret,
          totpEnabled: true,
          totpPendingSecret: null,
        },
      });

      await db.auditLog.create({
        data: {
          schoolId,
          userId,
          action: TOTP_ENABLE_AUDIT_ACTION,
          entityType: "user",
          entityId: userId,
          metadata: {},
        },
      });
    });
  }

  // Disables 2FA after re-verifying the owner's current password (defence
  // against a stolen session enabling someone to disable 2FA). Clears all
  // three TOTP columns. Writes an audit log.
  async disableTwoFactor(
    userId: string,
    schoolId: string,
    input: TotpDisableInput,
  ): Promise<void> {
    const user = await withTenant(schoolId, (db) =>
      db.user.findUniqueOrThrow({
        where: { id: userId },
        select: { passwordHash: true, totpEnabled: true },
      }),
    );

    if (!user.totpEnabled) {
      throw new ValidationError("Two-factor authentication is not currently enabled.");
    }

    if (!user.passwordHash) {
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid password.");
    }

    // Same attempt budget as staff re-authentication: this endpoint must
    // not be a faster password oracle than the confirmations it bypasses.
    const lockout = this.redis ? new LoginLockoutService(this.redis) : null;
    const identity = lockoutIdentity("staff-reauth", schoolId, userId);
    if (lockout) await lockout.check(identity, { slideHardLock: false, subject: "confirmation" });
    const passwordOk = await password
      .verifyPassword(user.passwordHash, input.currentPassword)
      .catch(() => false);
    if (!passwordOk) {
      if (lockout) await lockout.recordFailure(identity).catch(() => undefined);
      throw new UnauthorizedError("INVALID_CREDENTIALS", "Invalid password.");
    }
    if (lockout) await lockout.clear(identity).catch(() => undefined);

    await withTenant(schoolId, async (db) => {
      await db.user.update({
        where: { id: userId },
        data: { totpSecret: null, totpPendingSecret: null, totpEnabled: false },
      });

      await db.auditLog.create({
        data: {
          schoolId,
          userId,
          action: TOTP_DISABLE_AUDIT_ACTION,
          entityType: "user",
          entityId: userId,
          metadata: {},
        },
      });
    });
  }

  // Calls the SECURITY DEFINER function added in
  // 20260515000000_add_signup_uniqueness_function — returns two booleans
  // and never row data, so it leaks no cross-tenant information beyond
  // what the response itself would surface (a separate code per field).
  private async assertEmailAndPhoneAvailable(email: string, phone: string): Promise<void> {
    const rows = await basePrisma.$queryRaw<
      Array<{ email_taken: boolean; phone_taken: boolean }>
    >`SELECT * FROM auth_check_signup_uniqueness(${email}, ${phone})`;
    const check = rows[0];
    if (!check) {
      // Shouldn't happen — the SQL function always returns one row.
      throw new InternalError("Uniqueness pre-check returned no rows.");
    }
    if (check.email_taken) {
      throw new ConflictError("EMAIL_TAKEN", "An account with that email already exists.");
    }
    if (check.phone_taken) {
      throw new ConflictError("PHONE_TAKEN", "An account with that phone number already exists.");
    }
  }

}

// Selects — explicit so we never accidentally leak passwordHash, internal
// flags, or anything else added to the model in a future migration.

// Exported so other modules (e.g. UsersService.completeTour) return the
// exact same public-safe user shape instead of hand-rolling a second select
// that could drift (leak a field, or omit one the DTO expects).
export const USER_RESPONSE_SELECT = {
  id: true,
  schoolId: true,
  email: true,
  phone: true,
  firstName: true,
  lastName: true,
  isActive: true,
  emailVerified: true,
  phoneVerified: true,
  tourCompletedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

const ROLE_GRANT_SELECT = {
  role: { select: { key: true, name: true, permissions: true } },
} satisfies Prisma.UserRoleSelect;

// Wider than the original signup-only shape — matches SchoolMeDto so the
// /auth/me response can hydrate the onboarding wizard's forms without
// requiring a second round-trip to GET /schools/me on every page mount.
// Signup + login still return the same shape (defaults / nulls) which is
// fine: the SchoolMeDto interface accepts nullable fields throughout.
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
  modulePreferences: true,
  ndprConsent: true,
  ndprConsentAt: true,
  subjectAttendanceEnabled: true,
  positionVisibleToFamilies: true,
  positionOnReportCardPdf: true,
  resultWorkflowMode: true,
  chronicAbsenceThreshold: true,
  paystackSubaccountCode: true,
  paystackSplitCode: true,
  paystackPaymentsEnabled: true,
  bankName: true,
  bankAccountName: true,
  bankAccountNumber: true,
  bankDetailsEnabled: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SchoolSelect;

// Role.permissions is a Json column — Prisma types it as JsonValue. We
// store either `["*"]` or `string[]`. Anything else is a seed bug.
function coercePermissions(raw: Prisma.JsonValue): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is string => typeof p === "string");
}

// Map Prisma unique-constraint errors into typed ConflictErrors with stable
// sub-codes the client can branch on. Everything else passes through.
//
// Prisma's `meta.target` shape varies — sometimes it's the field name array
// (['email']), sometimes the index name as a string ('users_email_key'),
// occasionally undefined. We build a single search haystack from target +
// error message so substring matches against the field name catch every
// observed shape, with the message as a final fallback.
//
// Prisma 7 (pg adapter) has no `meta.target`: the constraint is in
// `meta.driverAdapterError.cause.constraint`, as `{ index: "users_email_key" }`
// or `{ fields: [...] }`, and the message names it too ("Unique constraint
// failed on the constraint: `schools_slug_key`"). Both go in the haystack.
// Exported for its spec (src/__tests__/prisma-7-errors.spec.ts).
export function translatePrismaError(err: unknown): unknown {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    const meta = err.meta as
      | {
          target?: unknown;
          driverAdapterError?: { cause?: { constraint?: { index?: unknown; fields?: unknown } } };
        }
      | undefined;
    const target = meta?.target;
    const constraint = meta?.driverAdapterError?.cause?.constraint;
    const fields: string[] = Array.isArray(target)
      ? target.map((t) => String(t))
      : typeof target === "string"
        ? [target]
        : [];
    if (typeof constraint?.index === "string") fields.push(constraint.index);
    if (Array.isArray(constraint?.fields)) fields.push(...constraint.fields.map((f) => String(f)));
    // The message is only a fallback: it carries a source snippet of the
    // failing call, which can name other fields (`email:` in a phone clash).
    const haystack = (fields.length > 0 ? fields.join(",") : (err.message ?? "")).toLowerCase();

    if (haystack.includes("slug")) {
      return new ConflictError("SCHOOL_SLUG_TAKEN", "That school slug is already taken.");
    }
    if (haystack.includes("email")) {
      return new ConflictError("EMAIL_TAKEN", "An account with that email already exists.");
    }
    if (haystack.includes("phone")) {
      return new ConflictError("PHONE_TAKEN", "An account with that phone number already exists.");
    }
    return new ConflictError("UNIQUE_VIOLATION", "That value is already taken.");
  }
  return err;
}
