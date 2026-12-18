import type { SetupStepDto } from "@school-kit/types";

// "School setup N% done" — THE single completion measure (#632).
//
// This used to add the school profile (logo/address/phone/email) on top of
// the checklist steps, while the checklist itself counted steps only, so
// one school showed two different percentages at once. The profile is a
// checklist step now (SetupStateService), inside the measure exactly once,
// and the API returns the same count as `completion`. Every surface —
// dashboard chip, checklist, staff app — reads this one number.
//
// Optional steps stay out: counting them would leave a fully-working
// school looking unfinished forever. Percent is floored, never rounded
// up to 100 while a step is outstanding.

export interface SetupProgress {
  percent: number;
  done: number;
  total: number;
  next: { label: string; href: string } | null;
}

const TIER_RANK = { required: 0, recommended: 1, optional: 2 } as const;

export function setupProgress(steps: SetupStepDto[]): SetupProgress {
  const work = steps
    .filter((s) => s.tier !== "optional")
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier]);
  const done = work.filter((s) => s.done).length;
  const total = work.length;
  const nextStep = work.find((s) => !s.done);
  return {
    percent: total === 0 ? 100 : Math.floor((done / total) * 100),
    done,
    total,
    next: nextStep ? { label: nextStep.title, href: nextStep.href } : null,
  };
}
