import * as crypto from "node:crypto";
import { Injectable } from "@nestjs/common";

import {
  Prisma,
  basePrisma,
  withTenant,
  DEFAULT_CLASS_LEVELS,
  defaultArmFor,
  type PrismaClient,
} from "@school-kit/db";
import {
  ConflictError,
  ForbiddenError,
  planFeatureAvailableForSchool,
  readReportCardDesign,
  DEFAULT_REPORT_CARD_DESIGN,
  NotFoundError,
  ValidationError,
  type OnboardingStep1Input,
  type OnboardingStep2Input,
  type OnboardingStep3Input,
  type OnboardingStep4Input,
  type OnboardingStep5Input,
  proposeAcademicCalendar,
  classLevelCodesForGroups,
  type OneScreenStartInput,
  type OnboardingStepResponse,
  type PatchSchoolInput,
  type SchoolLogoUrlDto,
  type SchoolMeDto,
  type SchoolPlanDto,
  SCHOOL_CONSENT_VERSION,
  readSchoolModulePreferences,
} from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check";
import { PaystackService } from "../../common/paystack/paystack.service";
import { currentPlanEnforcement, readSchoolPlan } from "../../common/plans/plan-limits";
import { redactEmail } from "../../common/redact";
import { portalBaseUrl } from "../../common/portal-url";
import { LOGO_URL_TTL_SECONDS, parseLogoExt } from "../../common/storage/school-logo";
import { StorageService } from "../../common/storage/storage.service";
import { AcademicCalendarService } from "../academic-calendar/academic-calendar.service.js";
import { publicSiteUrls } from "../../common/school-site-url.js";
import { assertReauthenticated, destinationDiffers, supersedeOpenCheckouts } from "../bank-transfers/bank-destination-change.js";

const INVITATION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

// Visual/UX overhaul initiative (2026-07-26) — real logo upload, replacing
// the raw URL text field. See step2-branding.dto.ts's header comment for
// the full history of why this existed as a text field for so long.
export const LOGO_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB — a logo, not a document
const LOGO_EXT_BY_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
} as const satisfies Record<string, "png" | "jpg" | "webp">;
type LogoExt = (typeof LOGO_EXT_BY_MIME)[keyof typeof LOGO_EXT_BY_MIME];

interface RequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

// Per-step payload union. The controller validates the raw body against the
// right Zod schema based on the :step param, so by the time the service sees
// it, `payload` is correctly shaped for that step. We keep the discriminator
// (step) explicit so future drift is a type error, not a runtime crash.
export type OnboardingStepPayload =
  | { step: 1; data: OnboardingStep1Input }
  | { step: 2; data: OnboardingStep2Input }
  | { step: 3; data: OnboardingStep3Input }
  | { step: 4; data: OnboardingStep4Input }
  | { step: 5; data: OnboardingStep5Input };

@Injectable()
export class SchoolsService {
  constructor(
    private readonly storage: StorageService,
    private readonly paystack: PaystackService,
    private readonly academicCalendar: AcademicCalendarService,
  ) {}

  // GET /schools/me — owner/admin only (Phase 2 slice 9 cp2, WS4). Returns the
  // authed user's school config. Teachers don't need it: the topbar reads the
  // school name from /auth/me (authCtx.school) and the subject-attendance flag
  // rides on /teacher-scope/me — so tightening this closes the slice-8-cp2
  // finding (any authed user could read school config) without breaking the
  // teacher portal. Role-asserted at the service (matching patchMe) rather than
  // @Permissions("school.read"): the latter would force PermissionsGuard onto
  // the whole Phase-0 schools controller (incl. the onboarding handler, which
  // has no clean permission) — deferred with the rest of the Phase-0 retrofit.
  async findMe(authCtx: AuthContext): Promise<SchoolMeDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return loadSchoolOrThrow(authCtx.schoolId);
  }

  // GET /schools/me/plan — owner or admin. The school's plan, its student
  // cap and how many students count toward it (docs/modules/plans.md).
  async getPlan(authCtx: AuthContext): Promise<SchoolPlanDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    return withTenant(authCtx.schoolId, (db) => readSchoolPlan(db, authCtx.schoolId));
  }

  // PATCH /schools/me — owner or admin updates the school's basics and/or
  // branding. Distinct from the wizard's POST /onboarding/:step: this is the
  // everyday edit path, callable both during onboarding (the wizard's
  // go-back-to-edit affordance) and after (settings page in Phase 0). It
  // does NOT touch onboarding_step or status — those are wizard-only.
  async patchMe(
    authCtx: AuthContext,
    input: PatchSchoolInput,
    reqCtx: RequestContext,
  ): Promise<SchoolMeDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);
    if (authCtx.support) {
      const forbidden = ["bankName","bankAccountName","bankAccountNumber","bankDetailsEnabled","reportCardDesign","modulePreferences","subjectAttendanceEnabled","positionVisibleToFamilies","positionOnReportCardPdf"] as const;
      if (forbidden.some((f) => input[f] !== undefined)) {
        throw new ForbiddenError("Support access cannot change bank, report-card or module settings.");
      }
    }

    // Where parents are told to pay is the one setting a hijacked session could
    // use to redirect money. A CHANGE needs the password again (403
    // REAUTHENTICATION_REQUIRED); identical values and every other field do not.
    // `currentPassword` is read here and never reaches `data` or the audit row.
    const destinationFieldsSent =
      input.bankName !== undefined || input.bankAccountName !== undefined || input.bankAccountNumber !== undefined;
    let destinationChanged = false;
    if (destinationFieldsSent) {
      const current = await withTenant(authCtx.schoolId, (db) =>
        db.school.findUniqueOrThrow({
          where: { id: authCtx.schoolId },
          select: { bankName: true, bankAccountName: true, bankAccountNumber: true },
        }),
      );
      destinationChanged = destinationDiffers(current, {
        bankName: input.bankName !== undefined ? input.bankName : current.bankName,
        bankAccountName: input.bankAccountName !== undefined ? input.bankAccountName : current.bankAccountName,
        bankAccountNumber: input.bankAccountNumber !== undefined ? input.bankAccountNumber : current.bankAccountNumber,
      });
      if (destinationChanged) await assertReauthenticated(authCtx, input.currentPassword);
    }

    // A changed destination supersedes every checkout parents already hold,
    // in the same transaction as the write (bank-destination-change.ts).
    const afterUpdate = destinationChanged
      ? async (db: PrismaClient) => {
          await supersedeOpenCheckouts(db, {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            ipAddress: reqCtx.ipAddress,
            via: "patch-schools-me",
          });
        }
      : undefined;

    // Build the update payload field-by-field. `motto` and `address` are
    // nullable on the model; the Zod schema strips them when absent but if
    // the caller sent the field as undefined we still want a no-op rather
    // than overwriting with NULL. (.strict() on the schema already rejects
    // unknown keys, so the only fields here are the known seven.)
    const data: Prisma.SchoolUpdateInput = {};
    if (input.reportCardDesign !== undefined) data.reportCardDesign = input.reportCardDesign as Prisma.InputJsonValue;
    if (input.name !== undefined) data.name = input.name;
    if (input.motto !== undefined) data.motto = input.motto;
    if (input.address !== undefined) data.address = input.address;
    if (input.phone !== undefined) data.phone = input.phone;
    if (input.email !== undefined) data.email = input.email;
    if (input.primaryColor !== undefined) data.primaryColor = input.primaryColor;
    // Direct bank transfer (2026-09-11). Without these four lines the schema
    // accepts the fields and patchMe silently drops them — the request
    // succeeds, the response looks right, and nothing is written. Caught by
    // the old->new audit spec, which found no change to record.
    if (input.bankName !== undefined) data.bankName = input.bankName;
    if (input.bankAccountName !== undefined) data.bankAccountName = input.bankAccountName;
    if (input.bankAccountNumber !== undefined) data.bankAccountNumber = input.bankAccountNumber;
    if (input.bankDetailsEnabled !== undefined) { data.bankDetailsEnabled = input.bankDetailsEnabled; data.directBankTransferEnabled = input.bankDetailsEnabled; }
    if (input.modulePreferences !== undefined) {
      data.modulePreferences = input.modulePreferences as Prisma.InputJsonValue;
    }
    // Slice 8 — the subject-attendance opt-in rides this same PATCH (owner/admin,
    // school.update audit). Reaching this endpoint is itself the enable path, so
    // it carries no opt-in gate.
    if (input.subjectAttendanceEnabled !== undefined) {
      data.subjectAttendanceEnabled = input.subjectAttendanceEnabled;
    }
    // Phase 8 / CP6a — the two class-position switches ride the same PATCH.
    if (input.positionVisibleToFamilies !== undefined) {
      data.positionVisibleToFamilies = input.positionVisibleToFamilies;
    }
    if (input.positionOnReportCardPdf !== undefined) {
      data.positionOnReportCardPdf = input.positionOnReportCardPdf;
    }
    if (input.resultWorkflowMode !== undefined) {
      data.resultWorkflowMode = input.resultWorkflowMode;
    }
    // Phase 9 / CP1.2 — the Attendance report's chronic-absence line.
    if (input.chronicAbsenceThreshold !== undefined) {
      data.chronicAbsenceThreshold = input.chronicAbsenceThreshold;
    }

    // Paystack subaccount routing (compressed plan-first, 2026-07-31).
    // "Enabling requires a valid code" is a cross-field rule the Zod schema
    // can't express, so it's checked here against the EFFECTIVE post-update
    // state (this payload's values where sent, the existing row otherwise) —
    // covers both "enable with no code ever configured" and "clear the code
    // while enabled is already true and this payload doesn't touch it."
    if (input.paystackSubaccountCode !== undefined || input.paystackPaymentsEnabled !== undefined) {
      const current = await basePrisma.school.findUnique({
        where: { id: authCtx.schoolId },
        select: {
          paystackSubaccountCode: true,
          paystackSplitCode: true,
          paystackPaymentsEnabled: true,
        },
      });
      const effectiveCode =
        input.paystackSubaccountCode !== undefined
          ? input.paystackSubaccountCode
          : (current?.paystackSubaccountCode ?? null);
      const subaccountChanged =
        input.paystackSubaccountCode !== undefined &&
        input.paystackSubaccountCode !== current?.paystackSubaccountCode;
      const effectiveEnabled =
        input.paystackPaymentsEnabled !== undefined
          ? input.paystackPaymentsEnabled
          : subaccountChanged
            ? false
            : (current?.paystackPaymentsEnabled ?? false);
      const effectiveSplitCode = subaccountChanged ? null : (current?.paystackSplitCode ?? null);

      if (effectiveEnabled && (!effectiveCode || !effectiveSplitCode)) {
        throw new ConflictError(
          "PAYSTACK_NOT_CONFIGURED",
          "Cannot enable Paystack payments until assisted setup has verified both the subaccount and its transaction split.",
        );
      }

      // Eager verification at save-time (not first-payment-time) — a typo'd
      // or dead code fails here, in the low-stakes settings screen, mirroring
      // resolveAccount/createTransferRecipient's identical pattern in the
      // payroll module. Skipped when the caller is clearing the code (null).
      //
      // business_name is surfaced back on the response (see the return
      // below) so the admin can visually confirm "is this actually my
      // school's Paystack account" — a wrong-but-real code (someone else's
      // subaccount) is syntactically valid and would pass the lookup alone;
      // the business name is the only signal that catches THAT mistake.
      // Deliberately NOT persisted to the school row or returned by GET
      // /schools/me afterward — it's a point-in-time confirmation of this
      // save, not a cached fact that could drift if the Paystack business
      // is later renamed.
      let verifiedBusinessName: string | null = null;
      if (input.paystackSubaccountCode !== undefined && input.paystackSubaccountCode !== null) {
        const subaccount = await this.paystack.getSubaccount(input.paystackSubaccountCode);
        verifiedBusinessName = subaccount.business_name;
      }

      if (input.paystackSubaccountCode !== undefined) {
        data.paystackSubaccountCode = input.paystackSubaccountCode;
        if (subaccountChanged) {
          // A split is bound to exactly one subaccount. Never let a replaced
          // code inherit the previous school's routing object.
          data.paystackSplitCode = null;
          data.paystackPaymentsEnabled = false;
        }
      }
      if (input.paystackPaymentsEnabled !== undefined) {
        data.paystackPaymentsEnabled = input.paystackPaymentsEnabled;
      }

      const school = await this.updateSchoolWithAudit(authCtx, data, "school.update", reqCtx, {
        changed: Object.keys(data),
      }, afterUpdate);
      return { ...school, paystackSubaccountBusinessName: verifiedBusinessName };
    }

    return this.updateSchoolWithAudit(authCtx, data, "school.update", reqCtx, {
      changed: Object.keys(data),
      ...(await this.bankDetailsAuditMetadata(authCtx, data)),
    }, afterUpdate);
  }

  // The standard school.update audit records field NAMES only
  // (`changed: Object.keys(data)`), which is right for most of this DTO and
  // NOT enough for a displayed bank account.
  //
  // A displayed account number is a fraud target with a quiet, delayed
  // failure: change the digits and every parent who transfers pays an
  // attacker, and nobody notices until reconciliation — by which point
  // "bankAccountNumber was changed" cannot distinguish a correction from a
  // theft. Old -> new is what makes that an answerable question.
  //
  // Deliberately scoped to these three fields rather than widening the whole
  // payload: `phone` is omitted from audit metadata today under the no-PII
  // rule, and dumping every value would reverse that decision as a side
  // effect.
  private async bankDetailsAuditMetadata(
    authCtx: AuthContext,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const TRACKED = ["bankName", "bankAccountName", "bankAccountNumber", "bankDetailsEnabled"] as const;
    const touched = TRACKED.filter((k) => k in data);
    if (touched.length === 0) return {};

    const before = await withTenant(authCtx.schoolId, async (db) =>
      db.school.findUnique({
        where: { id: authCtx.schoolId },
        select: {
          bankName: true,
          bankAccountName: true,
          bankAccountNumber: true,
          bankDetailsEnabled: true,
        },
      }),
    );

    const change: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of touched) {
      change[key] = { from: before ? before[key] : null, to: data[key] ?? null };
    }
    return { bankDetailsChange: change };
  }

  // POST /schools/me/onboarding/:step — owner-only. Three gates run in order:
  //   1. role check (owner)
  //   2. status check (must still be ONBOARDING)
  //   3. step gate (onboarding_step === step - 1)
  // Each step then writes its step-specific fields, advances onboarding_step,
  // and the final step also flips status to ACTIVE.
  async advanceOnboarding(
    authCtx: AuthContext,
    payload: OnboardingStepPayload,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner"]);

    const school = await basePrisma.school.findUnique({
      where: { id: authCtx.schoolId },
      select: { id: true, status: true, onboardingStep: true },
    });
    if (!school) {
      // AuthGuard already proved a session exists for this schoolId, so this
      // path is structurally unreachable in practice — keep it as a safety
      // belt so a bizarre race doesn't 500 the user.
      throw new NotFoundError("School not found.");
    }
    if (school.status !== "ONBOARDING") {
      throw new ConflictError(
        "ONBOARDING_ALREADY_COMPLETE",
        "Onboarding has already been completed for this school.",
      );
    }
    if (school.onboardingStep !== payload.step - 1) {
      throw new ConflictError(
        "INVALID_ONBOARDING_STEP",
        `Cannot advance to step ${payload.step} from completed step ${school.onboardingStep}.`,
      );
    }

    switch (payload.step) {
      case 1:
        return this.applyStep1(authCtx, payload.data, reqCtx);
      case 2:
        return this.applyStep2(authCtx, payload.data, reqCtx);
      case 3:
        return this.applyStep3(authCtx, payload.data, reqCtx);
      case 4:
        return this.applyStep4(authCtx, payload.data, reqCtx);
      case 5:
        return this.applyStep5(authCtx, payload.data, reqCtx);
    }
  }


  // POST /schools/me/onboarding/start — the one-screen start (2026-12-30).
  //
  // One call does what the 5-step wizard did, minus the deferrable parts:
  // name + phone saved, the ticked class groups switched on (unticked seeded
  // groups switched off), the academic calendar created, school ACTIVE.
  // Logo, invites, motto and address are deliberately absent — Settings and
  // the setup checklist own them now, after first value, not before it.
  //
  // Any onboardingStep is accepted (0–4): a school parked mid-wizard when
  // this shipped lands on the one screen and finishes there, no migration.
  // The step endpoints stay for in-flight clients; this is the web path.
  //
  // NDPR consent is captured exactly once. Signup already required it, so
  // for nearly every school this neither re-asks nor re-stamps it. Only a
  // school whose consent was never captured must send ndprConsent: true,
  // which is then stamped here — the one capture that school gets.
  //
  // ONE transaction, like applyStep5: ACTIVE without a calendar (or with
  // the wrong classes showing) is the stuck state this exists to prevent,
  // so all of it lands together or none of it does.
  async completeOneScreenStart(
    authCtx: AuthContext,
    data: OneScreenStartInput,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner"]);

    const school = await basePrisma.school.findUnique({
      where: { id: authCtx.schoolId },
      select: { id: true, status: true, ndprConsent: true },
    });
    if (!school) throw new NotFoundError("School not found.");
    if (school.status !== "ONBOARDING") {
      throw new ConflictError(
        "ONBOARDING_ALREADY_COMPLETE",
        "Onboarding has already been completed for this school.",
      );
    }
    const captureConsent = !school.ndprConsent;
    if (captureConsent && data.ndprConsent !== true) {
      throw new ValidationError(
        "NDPR_CONSENT_REQUIRED",
        "Please tick the box to agree before finishing setup.",
      );
    }

    const { active, inactive } = classLevelCodesForGroups(data.classGroups);
    const ndprConsentAt = new Date();

    const updated = await withTenant(authCtx.schoolId, async (db) => {
      // Make sure the seeded levels exist before toggling them: signup
      // seeds all 16, but a school provisioned without defaults must still
      // finish setup with usable classes. Idempotent (skipDuplicates on
      // the (school_id, code) unique index), custom levels untouched.
      await db.classLevel.createMany({
        data: DEFAULT_CLASS_LEVELS.map((level) => ({
          schoolId: authCtx.schoolId,
          code: level.code,
          name: level.name,
          stage: level.stage,
          orderIndex: level.orderIndex,
        })),
        skipDuplicates: true,
      });
      const levels = await db.classLevel.findMany({
        where: { code: { in: DEFAULT_CLASS_LEVELS.map((l) => l.code) } },
        select: { id: true, code: true, name: true },
      });
      // Every switched-on level needs its default arm, or "add a student
      // to Primary 1" has nowhere to put them. Same helper as signup.
      await db.classArm.createMany({
        data: levels
          .filter((level) => active.includes(level.code))
          .map((level) => {
            const arm = defaultArmFor(level);
            return {
              schoolId: authCtx.schoolId,
              classLevelId: level.id,
              name: arm.name,
              code: arm.code,
            };
          }),
        skipDuplicates: true,
      });
      await db.classLevel.updateMany({
        where: { code: { in: active } },
        data: { isActive: true },
      });
      await db.classLevel.updateMany({
        where: { code: { in: inactive } },
        data: { isActive: false },
      });

      // A school that somehow already has a calendar (support created it
      // while it sat in onboarding) keeps it — re-creating would throw
      // ACADEMIC_CALENDAR_EXISTS and strand the owner on this screen.
      const existingYears = await db.academicYear.count();
      if (existingYears === 0) {
        await this.academicCalendar.createInTransaction(
          db,
          authCtx.schoolId,
          authCtx.userId,
          data.calendar ?? proposeAcademicCalendar(new Date()),
          reqCtx.ipAddress,
        );
      }

      const row = await db.school.update({
        where: { id: authCtx.schoolId },
        data: {
          name: data.name,
          phone: data.phone,
          status: "ACTIVE",
          onboardingStep: 5,
          ...(captureConsent
            ? {
                ndprConsent: true,
                ndprConsentAt,
                ndprConsentVersion: SCHOOL_CONSENT_VERSION,
                ndprConsentBy: authCtx.userId,
              }
            : {}),
        },
        select: SCHOOL_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "onboarding.complete",
          entityType: "school",
          entityId: authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            completedAt: new Date().toISOString(),
            via: "one-screen-start",
            classGroups: data.classGroups,
            consentCapturedHere: captureConsent,
          },
        },
      });

      return row;
    });

    return { school: toSchoolMeDto(updated) };
  }

  private async applyStep1(
    authCtx: AuthContext,
    data: OnboardingStep1Input,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    const school = await this.updateSchoolWithAudit(
      authCtx,
      {
        name: data.name,
        motto: data.motto ?? null,
        address: data.address ?? null,
        phone: data.phone,
        email: data.email,
        onboardingStep: 1,
      },
      "onboarding.step1_complete",
      reqCtx,
      {
        schoolName: data.name,
        email: redactEmail(data.email),
        // phone deliberately omitted from audit metadata to follow the
        // "no PII in logs" rule; we'll capture redacted phone in Phase 3
        // once redactPhone exists.
      },
    );
    return { school };
  }

  private async applyStep2(
    authCtx: AuthContext,
    data: OnboardingStep2Input,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    // primaryColor is optional. An empty payload {} is a valid advance — a
    // school with no chosen colour still moves on. Logo is no longer part of
    // this step's payload at all — it's uploaded via the separate
    // POST /schools/me/logo (see uploadLogo() below), which the form calls
    // independently the moment a file is picked, same as expense receipts.
    const school = await this.updateSchoolWithAudit(
      authCtx,
      {
        primaryColor: data.primaryColor ?? null,
        onboardingStep: 2,
      },
      "onboarding.step2_complete",
      reqCtx,
      {
        primaryColor: data.primaryColor ?? null,
      },
    );
    return { school };
  }

  private async applyStep3(
    authCtx: AuthContext,
    data: OnboardingStep3Input,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    // Slice 6 creates Invitation rows but does NOT send email (Slice 7 wires
    // SMTP). Names from the form aren't persisted yet — the Invitation table
    // has no first/last name columns. Captured in audit metadata so they're
    // recoverable, and Slice 7 will revisit (either extend the table or
    // adjust the input shape).
    const now = Date.now();
    const expiresAt = new Date(now + INVITATION_TTL_MS);

    const invitationInputs = data.invites.map((invite) => {
      const rawToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
      return { invite, tokenHash };
    });

    const result = await withTenant(authCtx.schoolId, async (db) => {
      const created = await Promise.all(
        invitationInputs.map(({ invite, tokenHash }) =>
          db.invitation.create({
            data: {
              schoolId: authCtx.schoolId,
              email: invite.email,
              roleKey: "admin",
              tokenHash,
              invitedBy: authCtx.userId,
              expiresAt,
            },
            select: { id: true },
          }),
        ),
      );

      const updated = await db.school.update({
        where: { id: authCtx.schoolId },
        data: { onboardingStep: 3 },
        select: SCHOOL_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "onboarding.step3_complete",
          entityType: "school",
          entityId: authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata: {
            invitedCount: created.length,
            invitationIds: created.map((c) => c.id),
            invites: data.invites.map((i) => ({
              email: redactEmail(i.email),
              firstName: i.firstName ?? null,
              lastName: i.lastName ?? null,
            })),
          },
        },
      });

      return updated;
    });

    return { school: toSchoolMeDto(result) };
  }

  private async applyStep4(
    authCtx: AuthContext,
    _data: OnboardingStep4Input,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    // _data only carries `ndprConsent: true`, which the Zod literal already
    // guaranteed. The audit interest is the new ndprConsentAt timestamp, so
    // we re-stamp it here (overwriting the one signup set) — that's the
    // value a future compliance audit would point at as "the moment the
    // user finished reading the policy in the wizard."
    const ndprConsentAt = new Date();
    const school = await this.updateSchoolWithAudit(
      authCtx,
      {
        ndprConsent: true,
        ndprConsentAt,
        ndprConsentVersion: SCHOOL_CONSENT_VERSION,
        ndprConsentBy: authCtx.userId,
        onboardingStep: 4,
      },
      "onboarding.step4_complete",
      reqCtx,
      { ndprConsentAt: ndprConsentAt.toISOString(), version: SCHOOL_CONSENT_VERSION },
    );
    return { school };
  }

  // Step 5 — academic calendar, then activate.
  //
  // This step used to take no payload and only flip status to ACTIVE. As of
  // 2026-08-21 it also creates the school's first academic year and its three
  // terms (#198 — a production census found 36 of 42 real schools unable to
  // enroll, invoice, or mark a register for want of one).
  //
  // ONE transaction, not updateSchoolWithAudit() + a separate calendar call.
  // A school that went ACTIVE but whose calendar write failed would be
  // returned to precisely the broken state this step exists to prevent, and
  // would then be invisible to the wizard forever after (only the in-app
  // prompt could reach it). Activation and a usable calendar become true at
  // the same instant, or neither does.
  //
  // The "onboarding.complete" audit row is written unchanged and still last
  // (the one-shot onboarding nudge that keyed off it was replaced by the setup
  // reminders, docs/modules/activation.md), and the calendar write emits its own separate academic-calendar.create
  // row rather than folding into this one.
  private async applyStep5(
    authCtx: AuthContext,
    data: OnboardingStep5Input,
    reqCtx: RequestContext,
  ): Promise<OnboardingStepResponse> {
    const updated = await withTenant(authCtx.schoolId, async (db) => {
      await this.academicCalendar.createInTransaction(
        db,
        authCtx.schoolId,
        authCtx.userId,
        data.calendar ?? proposeAcademicCalendar(new Date()),
        reqCtx.ipAddress,
      );

      const school = await db.school.update({
        where: { id: authCtx.schoolId },
        data: { status: "ACTIVE", onboardingStep: 5 },
        select: SCHOOL_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "onboarding.complete",
          entityType: "school",
          entityId: authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata: { completedAt: new Date().toISOString() },
        },
      });

      return school;
    });

    return { school: toSchoolMeDto(updated) };
  }

  // POST /schools/me/logo — owner or admin. Multipart upload, separate from
  // patchMe/onboarding the same way expense.receiptUrl is separate from
  // expense create/update — mixing a multipart file with JSON fields in one
  // request is the complexity NestJS's file-upload story handles badly.
  async uploadLogo(
    authCtx: AuthContext,
    file: { buffer: Buffer; mimetype: string },
    reqCtx: RequestContext,
  ): Promise<SchoolMeDto> {
    await assertUserActiveAndHasOneOf(authCtx, ["owner", "admin"]);

    const ext = (LOGO_EXT_BY_MIME as Record<string, LogoExt | undefined>)[file.mimetype];
    if (!ext) {
      throw new ValidationError(
        "INVALID_LOGO_TYPE",
        `Logo must be one of: ${Object.keys(LOGO_EXT_BY_MIME).join(", ")}.`,
      );
    }

    return withTenant(authCtx.schoolId, async (db) => {
      const existing = await db.school.findUniqueOrThrow({
        where: { id: authCtx.schoolId },
        select: { logoUrl: true },
      });

      // school-logo is an extension-bearing key (storage.types.ts explains
      // why) — re-uploading with a DIFFERENT image format leaves the old
      // object behind unless we delete it explicitly first. Same extension
      // (or no previous logo) needs no cleanup: put() overwrites in place.
      const previousExt = parseLogoExt(existing.logoUrl);
      if (previousExt && previousExt !== ext) {
        await this.storage.delete(authCtx.schoolId, { kind: "school-logo", ext: previousExt });
      }

      const logoUrl = await this.storage.put(
        authCtx.schoolId,
        { kind: "school-logo", ext },
        file.buffer,
        file.mimetype,
      );

      const updated = await db.school.update({
        where: { id: authCtx.schoolId },
        data: { logoUrl },
        select: SCHOOL_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action: "school.logo_upload",
          entityType: "school",
          entityId: authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata: { mimetype: file.mimetype, size: file.buffer.length },
        },
      });

      return toSchoolMeDto(updated);
    });
  }

  // GET /schools/me/logo-url — any authenticated user of the school. No
  // owner/admin gate: this is read-only branding display (the topbar, for
  // every role), not sensitive config like findMe/patchMe guard.
  async getLogoUrl(authCtx: AuthContext): Promise<SchoolLogoUrlDto> {
    const school = await basePrisma.school.findUnique({
      where: { id: authCtx.schoolId },
      select: { logoUrl: true },
    });
    const ext = parseLogoExt(school?.logoUrl ?? null);
    if (!ext) {
      throw new NotFoundError("No logo has been uploaded for this school.");
    }
    const url = await this.storage.signUrl(
      authCtx.schoolId,
      { kind: "school-logo", ext },
      LOGO_URL_TTL_SECONDS,
    );
    return { url };
  }

  // Shared write helper: schools table update + audit row in one withTenant
  // transaction. schools is NOT under RLS, so the update itself doesn't need
  // the tenant GUC, but audit_logs IS, so we run both inside withTenant so
  // the audit insert satisfies the policy's WITH CHECK.
  private async updateSchoolWithAudit(
    authCtx: AuthContext,
    data: Prisma.SchoolUpdateInput,
    action: string,
    reqCtx: RequestContext,
    metadata: Prisma.InputJsonValue,
    afterUpdate?: (db: PrismaClient) => Promise<void>,
  ): Promise<SchoolMeDto> {
    return withTenant(authCtx.schoolId, async (db) => {
      if (data.reportCardDesign !== undefined && JSON.stringify(data.reportCardDesign) !== JSON.stringify(DEFAULT_REPORT_CARD_DESIGN)) {
        const school = await db.school.findUniqueOrThrow({ where: { id: authCtx.schoolId }, select: { plan: true, pioneerGrantedAt: true, pioneerEndsAt: true } });
        if (!planFeatureAvailableForSchool(school, "reportCardBranding", currentPlanEnforcement())) {
          throw new ForbiddenError("PLAN_FEATURE_UNAVAILABLE", "Report card design customisation requires a paid plan.");
        }
      }
      const updated = await db.school.update({
        where: { id: authCtx.schoolId },
        data,
        select: SCHOOL_RESPONSE_SELECT,
      });

      await db.auditLog.create({
        data: {
          schoolId: authCtx.schoolId,
          userId: authCtx.userId,
          action,
          entityType: "school",
          entityId: authCtx.schoolId,
          ipAddress: reqCtx.ipAddress,
          metadata,
        },
      });
      if (afterUpdate) await afterUpdate(db);

      return toSchoolMeDto(updated);
    });
  }
}

// -------------------------------------------------------------------------
// helpers
// -------------------------------------------------------------------------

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
  reportCardDesign: true,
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

type SchoolRow = Prisma.SchoolGetPayload<{ select: typeof SCHOOL_RESPONSE_SELECT }>;

function toSchoolMeDto(school: SchoolRow): SchoolMeDto {
  return {
    id: school.id,
    name: school.name,
    slug: school.slug,
    motto: school.motto,
    logoUrl: school.logoUrl,
    address: school.address,
    phone: school.phone,
    email: school.email,
    primaryColor: school.primaryColor,
    reportCardDesign: readReportCardDesign(school.reportCardDesign),
    status: school.status,
    onboardingStep: school.onboardingStep,
    modulePreferences: readSchoolModulePreferences(school.modulePreferences),
    ndprConsent: school.ndprConsent,
    ndprConsentAt: school.ndprConsentAt,
    subjectAttendanceEnabled: school.subjectAttendanceEnabled,
    positionVisibleToFamilies: school.positionVisibleToFamilies,
    positionOnReportCardPdf: school.positionOnReportCardPdf,
    resultWorkflowMode: school.resultWorkflowMode as "SIMPLE" | "CONTROLLED",
    chronicAbsenceThreshold: school.chronicAbsenceThreshold,
    bankName: school.bankName,
    bankAccountName: school.bankAccountName,
    bankAccountNumber: school.bankAccountNumber,
    bankDetailsEnabled: school.bankDetailsEnabled,
    portalUrl: portalBaseUrl(),
    siteUrls: publicSiteUrls(school.slug),
    paystackSubaccountCode: school.paystackSubaccountCode,
    paystackSplitCode: school.paystackSplitCode,
    paystackPaymentsEnabled: school.paystackPaymentsEnabled,
    // Only patchMe's own return (above) ever overrides this to a real value
    // — see SchoolMeDto's field comment.
    paystackSubaccountBusinessName: null,
    createdAt: school.createdAt,
    updatedAt: school.updatedAt,
  };
}

async function loadSchoolOrThrow(schoolId: string): Promise<SchoolMeDto> {
  const school = await basePrisma.school.findUnique({
    where: { id: schoolId },
    select: SCHOOL_RESPONSE_SELECT,
  });
  if (!school) {
    throw new NotFoundError("School not found.");
  }
  return toSchoolMeDto(school);
}

// Exported so the controller can call it with `step` already coerced.
// Kept here (rather than in the controller) so test code can construct the
// payload union without depending on Nest internals.
export function buildOnboardingPayload(step: number, raw: unknown): OnboardingStepPayload {
  switch (step) {
    case 1:
    case 2:
    case 3:
    case 4:
    case 5:
      // The actual Zod parse happens in the controller (so VALIDATION_ERROR
      // is shaped the same way as everywhere else). This helper just narrows
      // the union once we've validated.
      return { step, data: raw } as OnboardingStepPayload;
    default:
      throw new ValidationError("step must be an integer between 1 and 5", {
        issues: [{ path: "step", code: "out_of_range", message: `got ${step}` }],
      });
  }
}
