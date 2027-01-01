import {
  isPioneerActive,
  resolveEntitlement,
  type EntitlementSource,
  type SchoolPlan,
} from "@school-kit/types";

import { ForbiddenError, PLAN_ERROR_CODES, type PlanEnforcement } from "@school-kit/types";
import type { FeatureSwitchesService } from "../features/feature-switches.service.js";

// HR / Branches entitlement (Phase A) — the one place the rule runs.
//
// Paid plan OR pioneer-active OR manual feature switch, in that precedence
// for the reported source (resolveEntitlement in @school-kit/types). Plain
// function taking a loader, like plan-limits.ts takes the caller's client,
// because the three callers read the school row differently and each already
// holds what it needs: HR and HR payroll through withTenant, Branches
// through basePrisma (auth.service.ts deliberately does not import
// FeatureSwitchesModule; it passes its existing switches instance here).
//
// Pioneer fields are read fresh from the school row on every call — the
// callers already query that row, the select just widens — so marking,
// ending or revoking pioneer takes effect on the next request with no cache
// to invalidate. The manual path keeps the feature-switch cache and its
// documented staleness bound.
//
// FEATURES_DISABLED semantics are preserved exactly: paid and pioneer
// short-circuit before the switch is consulted, so FEATURES_DISABLED=hr (or
// branches) kills only the manual grant, never a paid or pioneer school.
// That matches how a paid plan already behaved; it is not a full HR kill.

export interface EntitlementSchoolRow {
  plan: SchoolPlan;
  pioneerGrantedAt: Date | null;
  pioneerEndsAt: Date | null;
}

export interface SchoolEntitlement {
  entitled: boolean;
  plan: SchoolPlan;
  source: EntitlementSource;
}

export async function schoolEntitlement(
  load: () => Promise<EntitlementSchoolRow | null>,
  switches: Pick<FeatureSwitchesService, "isOn">,
  schoolId: string,
  key: "hr" | "branches" | "cbt" | "section-settlement" | "ai-assistant",
  now: Date = new Date(),
): Promise<SchoolEntitlement> {
  const school = await load();
  const plan = school?.plan ?? "FREE";
  const pioneerActive = isPioneerActive(
    school ?? { pioneerGrantedAt: null, pioneerEndsAt: null },
    now,
  );
  if (plan !== "FREE" || pioneerActive) {
    return { plan, ...resolveEntitlement({ plan, pioneerActive, manualSwitchOn: false }) };
  }
  const manualSwitchOn = await switches.isOn(schoolId, key);
  return { plan, ...resolveEntitlement({ plan, pioneerActive: false, manualSwitchOn }) };
}

/** Phase B: refuse a paid feature under enforce only; warn never blocks. */
export async function assertPaidEntitlement(
  load: () => Promise<EntitlementSchoolRow | null>,
  switches: Pick<FeatureSwitchesService, "isOn">,
  schoolId: string,
  key: "cbt" | "section-settlement" | "ai-assistant",
  label: string,
  enforcement: PlanEnforcement,
): Promise<void> {
  if (enforcement !== "enforce") return;
  const e = await schoolEntitlement(load, switches, schoolId, key);
  if (e.entitled) return;
  throw new ForbiddenError(PLAN_ERROR_CODES.FEATURE_UNAVAILABLE,
    `${label} is on paid plans and for Pioneer schools. Contact SchoolKit to move to a paid plan.`,
    { feature: key, plan: e.plan });
}
