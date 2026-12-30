import { z } from "zod";

import { academicCalendarSchema } from "./academic-calendar.dto.js";

// One-screen start (2026-12-30) — replaces the 5-step wizard as the path a
// new owner walks. One screen asks only what the school cannot run without:
//
//   - school name + phone (prefilled from signup, editable inline)
//   - which classes the school runs (grouped chips, below)
//   - the term dates (suggested, shown as one line, changeable)
//
// Logo, motto, address and admin invites are NOT here: they live in Settings
// and the setup checklist, where an owner can do them when they have the
// details to hand. NDPR consent is not re-asked either — signup already
// captured it (signupOwnerSchema requires it) and that capture stands.
// `ndprConsent` is accepted only for the rare school whose consent was never
// captured (e.g. provisioned before the field existed): the service requires
// it then, and ignores it otherwise, so consent is captured exactly once.
//
// The old step endpoints (POST /schools/me/onboarding/1..5) stay working for
// in-flight clients and fixtures; the web app no longer sends owners there.

// The five groups an owner thinks in, mapped to the seeded class-level codes
// (packages/db/src/seeds/class-levels.ts). Ticking a group switches its
// levels on; leaving it unticked switches those seeded levels off, so a
// nursery-only school never sees JSS/SSS in its class lists. Levels the
// school created or renamed itself are never touched — only these codes.
export const ONBOARDING_CLASS_GROUPS = [
  { key: "creche", label: "Crèche", detail: "Crèche", levelCodes: ["creche"] },
  {
    key: "nursery",
    label: "Nursery",
    detail: "Reception, KG 1, KG 2",
    levelCodes: ["reception", "kg1", "kg2"],
  },
  {
    key: "primary",
    label: "Primary",
    detail: "Primary 1–6",
    levelCodes: ["pri1", "pri2", "pri3", "pri4", "pri5", "pri6"],
  },
  { key: "jss", label: "JSS", detail: "JSS 1–3", levelCodes: ["jss1", "jss2", "jss3"] },
  { key: "sss", label: "SSS", detail: "SSS 1–3", levelCodes: ["sss1", "sss2", "sss3"] },
] as const;

export type OnboardingClassGroupKey = (typeof ONBOARDING_CLASS_GROUPS)[number]["key"];

export const ONBOARDING_CLASS_GROUP_KEYS = ONBOARDING_CLASS_GROUPS.map(
  (g) => g.key,
) as unknown as readonly [OnboardingClassGroupKey, ...OnboardingClassGroupKey[]];

/** Seeded level codes to switch on / off for the groups an owner ticked. */
export function classLevelCodesForGroups(groups: readonly OnboardingClassGroupKey[]): {
  active: string[];
  inactive: string[];
} {
  const ticked = new Set(groups);
  const active: string[] = [];
  const inactive: string[] = [];
  for (const group of ONBOARDING_CLASS_GROUPS) {
    (ticked.has(group.key) ? active : inactive).push(...group.levelCodes);
  }
  return { active, inactive };
}

// Same phone rule as step 1 / signup, so validation cannot drift by surface.
const PHONE_RE = /^\+?[0-9]{10,15}$/;

export const oneScreenStartSchema = z
  .object({
    name: z.string().trim().min(2, "Enter your school's name.").max(120),
    phone: z
      .string()
      .trim()
      .regex(PHONE_RE, "Enter a phone number with 10–15 digits."),
    classGroups: z
      .array(z.enum(ONBOARDING_CLASS_GROUP_KEYS))
      .min(1, "Choose at least one group of classes.")
      .max(ONBOARDING_CLASS_GROUPS.length)
      .refine((groups) => new Set(groups).size === groups.length, {
        message: "Each group of classes can be chosen once.",
      }),
    // Omitted = the suggested calendar, same contract as step 5.
    calendar: academicCalendarSchema.optional(),
    // Only for a school whose consent was never captured; see header.
    ndprConsent: z.literal(true).optional(),
  })
  .strict();

export type OneScreenStartInput = z.infer<typeof oneScreenStartSchema>;
