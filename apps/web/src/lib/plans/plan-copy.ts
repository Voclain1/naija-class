import type { PlanStatusDto, SchoolPlanDto, SchoolPlanFeatureDto } from "@school-kit/types";

// The words for a school's plan usage, in one place so Settings → Plan and the
// Students notice say the same thing. Pure, so it is unit-tested.

const n = (v: number) => v.toLocaleString("en-NG");

/** One sentence: where the school is against its cap. */
export function planUsageSentence(p: SchoolPlanDto): string {
  if (p.studentCap === null) {
    return `Your school is on the ${p.label} plan, with no limit on students. ${n(p.studentsOnRoll)} are on the roll.`;
  }
  if (p.status === "over") {
    return `Your school has ${n(p.studentsOnRoll)} students on the roll, more than the ${n(p.studentCap)} its ${p.label} plan covers.`;
  }
  return `Your school has ${n(p.studentsOnRoll)} of the ${n(p.studentCap)} students its ${p.label} plan covers.`;
}

/** What happens next, or null when there is nothing to say. */
export function planConsequenceSentence(p: SchoolPlanDto): string | null {
  if (p.studentCap === null || p.status === "ok") return null;
  if (p.enforcement === "warn") {
    return "During early access nothing is blocked. Talk to SchoolKit about a bigger plan.";
  }
  return p.status === "over"
    ? "New students can't be added until your plan changes. Talk to SchoolKit about a bigger plan."
    : `Once you reach ${n(p.studentCap)}, new students can't be added until your plan changes.`;
}

/** A plan feature's state in words: in the plan, free for now, or not in the plan. */
export function planFeatureStatus(f: Pick<SchoolPlanFeatureDto, "included" | "available">): string {
  if (f.included) return "Included";
  return f.available ? "Included for now" : "On paid plans";
}

export function pioneerSentence(p: Pick<SchoolPlanDto,"pioneerActive"|"pioneerEndsAt"|"pioneerLockedPlan"|"pioneerLockedPricePerTermKobo">): string | null {
  if (!p.pioneerActive && !p.pioneerEndsAt) return null;
  const end = p.pioneerEndsAt ? new Date(p.pioneerEndsAt).toLocaleDateString("en-NG",{day:"numeric",month:"long",year:"numeric"}) : null;
  const locked = p.pioneerLockedPricePerTermKobo != null ? ` Locked Pioneer price: ₦${n(Math.round(p.pioneerLockedPricePerTermKobo/100))} per term${p.pioneerLockedPlan?` (${p.pioneerLockedPlan})`:""}, honoured even if prices rise.` : "";
  return p.pioneerActive
    ? `Pioneer school: paid features included and no student limit during your free term${end?`, which ends ${end}`:""}.${locked}`
    : `Your Pioneer free term ended${end?` on ${end}`:""}. Paid features now follow your plan.${locked}`;
}
export function planStatusChipLabel(s: PlanStatusDto): string {
  if (s.pioneerActive) return s.pioneerEndsAt ? `Pioneer · ends ${new Date(s.pioneerEndsAt).toLocaleDateString("en-NG",{day:"numeric",month:"short"})}` : "Pioneer school";
  return `${s.label} plan`;
}
