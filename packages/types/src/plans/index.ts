import { z } from "zod";

// Plans and student caps (2026-10-11). docs/modules/plans.md.
//
// The plans are the ones published on the marketing site (schoolkit-landing,
// lib/brand.ts). Only the student caps live here: prices are not stored in
// the app, because nothing bills yet and the site is the one place a price is
// written (plans.md D1).

export const SCHOOL_PLANS = ["FREE", "STARTER", "GROWTH", "PROFESSIONAL", "ENTERPRISE"] as const;
export type SchoolPlan = (typeof SCHOOL_PLANS)[number];

export const PLAN_LABELS: Record<SchoolPlan, string> = {
  FREE: "Free",
  STARTER: "Starter",
  GROWTH: "Growth",
  PROFESSIONAL: "Professional",
  ENTERPRISE: "Enterprise",
};

/** Students on the roll each plan covers. Null: by agreement (no cap unless overridden). */
export const PLAN_STUDENT_CAPS: Record<SchoolPlan, number | null> = {
  FREE: 100,
  STARTER: 200,
  GROWTH: 600,
  PROFESSIONAL: 1200,
  ENTERPRISE: null,
};

/**
 * Phase 9 / CP8.3 (phase-9.md §17.11, owner 2026-10-18): announcement emails a
 * school may send in a Lagos day. Part of the pricing, so it applies whatever
 * PLAN_ENFORCEMENT says: every email costs money.
 */
export const PLAN_ANNOUNCEMENT_EMAILS_PER_DAY: Record<SchoolPlan, number> = {
  FREE: 200,
  STARTER: 400,
  GROWTH: 1200,
  PROFESSIONAL: 2400,
  ENTERPRISE: 5000,
};

/** Statuses that count toward the cap (plans.md D2). Withdrawn and graduated do not. */
export const ON_ROLL_STUDENT_STATUSES = ["ACTIVE", "INACTIVE", "SUSPENDED"] as const;

/** The cap for a school: its override if it has one, else its plan's. */
export function studentCapFor(plan: SchoolPlan, override: number | null): number | null {
  return override ?? PLAN_STUDENT_CAPS[plan];
}

/** At or above this share of the cap, owners and admins see a notice. */
export const PLAN_NEAR_CAP_RATIO = 0.9;

export type PlanUsageStatus = "ok" | "near" | "over";

export function planUsageStatus(studentsOnRoll: number, cap: number | null): PlanUsageStatus {
  if (cap === null) return "ok";
  if (studentsOnRoll > cap) return "over";
  return studentsOnRoll >= Math.ceil(cap * PLAN_NEAR_CAP_RATIO) ? "near" : "ok";
}

/**
 * PLAN_ENFORCEMENT on the API (plans.md D3). "warn" blocks nothing; "enforce"
 * refuses new students past the cap. Anything else, including unset, is warn.
 */
export type PlanEnforcement = "warn" | "enforce";

export function parsePlanEnforcement(raw: string | undefined): PlanEnforcement {
  return raw?.trim().toLowerCase() === "enforce" ? "enforce" : "warn";
}

export const PLAN_ERROR_CODES = {
  STUDENT_LIMIT: "PLAN_STUDENT_LIMIT",
  FEATURE_UNAVAILABLE: "PLAN_FEATURE_UNAVAILABLE",
} as const;

// ---------------------------------------------------------------------------
// Features by plan (2026-10-11, plans.md D5). The owner's decision for report
// cards on Free (revised 2026-11-06): complete standard reports, including
// positions/cumulative results. Custom design and AI drafts are paid.
// Like the caps, paid restrictions only take effect under
// PLAN_ENFORCEMENT=enforce; under warn every school has them.
// ---------------------------------------------------------------------------
// aiMarkingFeedback (2026-10-16, phase-9.md §12 CP4b-D1): AI drafts of
// marking feedback, kept off Free like the report comment drafts.
export const PLAN_FEATURES = ["reportCardBranding", "aiReportComments", "reportCardPositions", "aiMarkingFeedback"] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

export const PLAN_FEATURE_LABELS: Record<PlanFeature, string> = {
  reportCardBranding: "Report card templates, colours and custom fields",
  aiReportComments: "AI drafts of report card comments",
  reportCardPositions: "Class positions and cumulative results on report cards",
  aiMarkingFeedback: "AI drafts of marking feedback",
};

/** The cheapest plan that includes each feature. */
export const PLAN_FEATURE_MIN_PLAN: Record<PlanFeature, SchoolPlan> = {
  reportCardBranding: "STARTER",
  aiReportComments: "STARTER",
  reportCardPositions: "FREE",
  aiMarkingFeedback: "STARTER",
};

/** Whether the plan includes the feature, whatever the enforcement switch says. */
export function planIncludesFeature(plan: SchoolPlan, feature: PlanFeature): boolean {
  return SCHOOL_PLANS.indexOf(plan) >= SCHOOL_PLANS.indexOf(PLAN_FEATURE_MIN_PLAN[feature]);
}

/** Whether the school gets the feature now: always under warn, by plan under enforce. */
export function planFeatureAvailable(plan: SchoolPlan, feature: PlanFeature, enforcement: PlanEnforcement): boolean {
  return enforcement === "warn" || planIncludesFeature(plan, feature);
}

/** Phase B (2027-01-01): pioneer-active schools get every paid feature. */
export function planFeatureAvailableForSchool(
  school: { plan: SchoolPlan; pioneerGrantedAt: Date | string | null; pioneerEndsAt: Date | string | null },
  feature: PlanFeature,
  enforcement: PlanEnforcement,
  now: Date = new Date(),
): boolean {
  return isPioneerActive(school, now) || planFeatureAvailable(school.plan, feature, enforcement);
}

/** Paid/Pioneer-active feature set decided 2027-01-01. Store is FREE. */
export const PAID_FEATURES = [
  "hr", "branches", "reportCardBranding", "aiReportComments", "aiMarkingFeedback",
  "sectionSettlementRouting", "cbt", "aiAssistant",
] as const;
export const FREE_FEATURES = [
  "students", "classes", "terms", "attendance", "fees", "directTransfer",
  "parentPortalBasics", "standardReports", "joinLinks", "imports",
  "admissions", "announcements", "store",
] as const;
/** Finite pioneer announcement tier (every email costs money): Professional. */
export const PIONEER_ANNOUNCEMENT_EMAILS_PER_DAY = PLAN_ANNOUNCEMENT_EMAILS_PER_DAY.PROFESSIONAL;
export function announcementEmailsPerDayFor(school:{plan:SchoolPlan;pioneerGrantedAt:Date|string|null;pioneerEndsAt:Date|string|null},now=new Date()):number{
  return isPioneerActive(school,now)?PIONEER_ANNOUNCEMENT_EMAILS_PER_DAY:PLAN_ANNOUNCEMENT_EMAILS_PER_DAY[school.plan];
}
export interface PlanStatusDto {
  plan: SchoolPlan; label: string; pioneerActive: boolean;
  pioneerGrantedAt: string | null; pioneerEndsAt: string | null;
  pioneerLockedPlan: SchoolPlan | null; pioneerLockedPricePerTermKobo: number | null;
  enforcement: PlanEnforcement;
}

// ---------------------------------------------------------------------------
// Pioneer status and HR/Branches entitlement (Phase A).
//
// Pioneer is a dated, operator-set status on the school
// (School.pioneerGrantedAt / pioneerEndsAt), distinct from the inert
// earlyAccessGrantedAt marker and from the manual `hr` / `branches` feature
// switches. It entitles exactly the two features that used to be granted by
// those switches alone — HR core (with payroll) and Branches. It does NOT
// lift student caps, PLAN_FEATURES or announcement limits: those stay
// governed by the plan and PLAN_ENFORCEMENT exactly as before.
// ---------------------------------------------------------------------------

/**
 * Whether the school's pioneer period is live at `now`. No grant stamp is
 * never pioneer; a future grant stamp is not yet pioneer; a null end is
 * open-ended until the operator ends or revokes it; the end instant itself
 * is already over (endsAt is exclusive), so "ends 31 Jan" stored as the
 * first instant of 1 Feb covers the whole of 31 Jan.
 */
export function isPioneerActive(
  school: { pioneerGrantedAt: Date | string | null; pioneerEndsAt: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (!school.pioneerGrantedAt) return false;
  const grantedAt = new Date(school.pioneerGrantedAt).getTime();
  if (Number.isNaN(grantedAt) || grantedAt > now.getTime()) return false;
  if (!school.pioneerEndsAt) return true;
  const endsAt = new Date(school.pioneerEndsAt).getTime();
  return !Number.isNaN(endsAt) && now.getTime() < endsAt;
}

/**
 * Why a school is (or is not) entitled to HR / Branches. "manual" is the
 * operator-set `hr` / `branches` feature switch on its own — before Phase A
 * that reported as "pioneer", which made a hand-granted switch
 * indistinguishable from a real pioneer period.
 */
export type EntitlementSource = "paid" | "pioneer" | "manual" | "none";

/**
 * The one entitlement rule: paid plan OR pioneer-active OR manual switch.
 * Precedence (paid > pioneer > manual) decides only the reported source;
 * entitlement itself is the OR of the three.
 */
export function resolveEntitlement(input: {
  plan: SchoolPlan;
  pioneerActive: boolean;
  manualSwitchOn: boolean;
}): { entitled: boolean; source: EntitlementSource } {
  if (input.plan !== "FREE") return { entitled: true, source: "paid" };
  if (input.pioneerActive) return { entitled: true, source: "pioneer" };
  if (input.manualSwitchOn) return { entitled: true, source: "manual" };
  return { entitled: false, source: "none" };
}

export interface SchoolPlanFeatureDto {
  feature: PlanFeature;
  label: string;
  /** In the school's plan. */
  included: boolean;
  /** The school has it now (true for every feature under warn). */
  available: boolean;
}

// GET /schools/me/plan
export interface SchoolPlanDto {
  plan: SchoolPlan;
  label: string;
  /** Null: no cap. */
  studentCap: number | null;
  studentsOnRoll: number;
  enforcement: PlanEnforcement;
  status: PlanUsageStatus;
  features: SchoolPlanFeatureDto[];
  announcementEmailsPerDay: number;
  pioneerActive: boolean;
  pioneerGrantedAt: string | null;
  pioneerEndsAt: string | null;
  pioneerLockedPlan: SchoolPlan | null;
  pioneerLockedPricePerTermKobo: number | null;
}

// PATCH /platform-admin/schools/:schoolId/plan
export const PLATFORM_ADMIN_STUDENT_CAP_MAX = 100_000;

export const platformAdminSetPlanSchema = z
  .object({
    plan: z.enum(SCHOOL_PLANS),
    studentCapOverride: z.number().int().positive().max(PLATFORM_ADMIN_STUDENT_CAP_MAX).nullable(),
  })
  .strict();

export type PlatformAdminSetPlanInput = z.infer<typeof platformAdminSetPlanSchema>;

export interface PlatformAdminSetPlanResponse {
  schoolId: string;
  plan: SchoolPlan;
  studentCapOverride: number | null;
  studentCap: number | null;
}
