import type { SchoolPlan } from "../plans/index.js";
import type { FeatureSwitchMap } from "../feature-switches/index.js";
import type { SmsSenderStatus } from "../sms-sender/sms-sender.dto.js";

// GET /platform-admin/schools — mirrors platform_admin_list_schools()'s
// return shape exactly (see CLAUDE.md's SECURITY DEFINER inventory). Keep
// this in sync with that function's column list — it is the single source
// of truth for what this surface is allowed to expose.
export interface PlatformAdminSchoolDto {
  schoolId: string;
  name: string;
  // The school's public URL key. On the roster because two schools can share
  // a name, and the slug is what tells them apart before an operator acts.
  slug: string;
  createdAt: string;
  isActive: boolean;
  studentCount: number;
  staffCount: number;
  // True iff an unaccepted, unexpired `owner`-role Invitation exists for
  // this school — i.e. it was provisioned via POST /platform-admin/schools
  // and the owner hasn't accepted yet. Always false for self-serve schools.
  // True when a staff account at the school holds the `owner` role. False
  // means nobody has accepted an owner invitation yet — the case the
  // dashboard offers "resend owner invite" for, whether or not the last
  // invitation has expired.
  hasOwner: boolean;
  ownerInvitePending: boolean;
  ownerInviteExpiresAt: string | null;
  // When this school was marked early-access, or null (the default, and the
  // overwhelming majority). Purely a marker today — NOTHING reads it to make
  // a decision. It exists so that when paid tiers ship, "who was here early
  // and should be grandfathered" is answerable from a deliberate flag rather
  // than reverse-engineered from createdAt. See School.earlyAccessGrantedAt
  // in schema.prisma and docs/deferred.md "Pricing / tier enforcement".
  earlyAccessGrantedAt: string | null;
  // The per-school AI kill switch (School.aiEnabled). Unlike
  // earlyAccessGrantedAt above, this one is NOT inert — it is read on the hot
  // path by AiGenerationService.reserve(). True here does not mean the school
  // is actually generating anything: the platform-wide AI_ENABLED env var is
  // a separate gate this field says nothing about. Toggled via
  // PATCH /platform-admin/schools/:schoolId/ai.
  aiEnabled: boolean;
  // The per-school monthly AI cap in tokens as set by an operator, or null
  // for "the platform default". Set via
  // PATCH /platform-admin/schools/:schoolId/ai-budget.
  aiMonthlyTokenBudget: number | null;
  // What the budget check actually enforces: the value above, or the
  // platform default when it is null. Returned so the dashboard never has to
  // carry its own copy of the default.
  aiEffectiveMonthlyTokenBudget: number;
  // The per-school staff mobile rollout gate (School.staffMobileEnabled,
  // DEFAULT false). Toggled via PATCH /platform-admin/schools/:schoolId/
  // staff-mobile. Present here so that endpoint is not a blind write — and
  // specifically so a DISABLE is checkable: an ENABLE has an accidental
  // substitute proof (a successful staff mobile login can only happen when the
  // flag is true, since it is re-read at both password acceptance and 2FA
  // challenge completion), but a disable has none — "nobody logged in" is not
  // an observation. Says nothing about WHICH staff: role grants and the
  // per-principal guards are separate gates.
  staffMobileEnabled: boolean;
  // SchoolKit's own test/demo/QA tenant (School.isInternalTestSchool,
  // DEFAULT false). Toggled via PATCH /platform-admin/schools/:schoolId/
  // internal-test. Present here so that endpoint is not a blind write. A
  // flagged school keeps working in full; only its search state changes —
  // its public pages are served noindex, it leaves the sitemap index and
  // it serves no per-school sitemap (docs/technical-seo.md). Read through
  // schoolSearchEligibility in the API, never ad hoc.
  isInternalTestSchool: boolean;
  // When a platform admin suspended the school, or null. While set, every
  // sign-in is refused and live sessions end at their next request.
  suspendedAt: string | null;
  /** Smart Student Import switched on for this school (2026-10-11). */
  smartImportEnabled: boolean;
  /** Plan and cap (2026-10-11, docs/modules/plans.md). */
  plan: SchoolPlan;
  studentCapOverride: number | null;
  /** The cap in force: the override, else the plan's. Null: no cap. */
  studentCap: number | null;
  /** Students that count toward the cap (not withdrawn or graduated). */
  studentsOnRoll: number;
  /**
   * The school's own SMS sender name and where its request stands (2026-10-11,
   * docs/modules/school-identity.md slice 2). Public by nature: an approved
   * name is printed on every SMS the school sends.
   */
  smsSenderId: string | null;
  smsSenderStatus: SmsSenderStatus;
  /**
   * The school's own feature switches, every known key resolved to on or off
   * (2026-11-06, docs/modules/feature-switches.md). The read for
   * PATCH .../features. Deliberately NOT combined with the API's
   * FEATURES_DISABLED variable, which this surface neither reads nor reports,
   * as PATCH .../ai does not report AI_ENABLED.
   */
  featureSwitches: FeatureSwitchMap;
  /**
   * Pioneer status (Phase A): when the operator marked the school pioneer,
   * and when that period ends (null end = open-ended; both null = never
   * marked or revoked). Unlike earlyAccessGrantedAt above this IS read to
   * make a decision — a pioneer-active school is entitled to HR and
   * Branches on the Free plan (resolveEntitlement). Set via
   * PATCH /platform-admin/schools/:schoolId/pioneer. Independent of the
   * early-access marker and of the manual `hr`/`branches` switches:
   * marking one never sets the others.
   */
  pioneerGrantedAt: string | null;
  pioneerEndsAt: string | null;
  /** Pioneer period live right now, computed by the API (isPioneerActive). */
  pioneerActive: boolean;
}
