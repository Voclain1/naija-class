# 2027-01-01 — Pioneer gate, Phase A

## Today's outcome
Pioneer becomes a real, dated status on the school instead of a label for a
hand-flipped feature switch — without changing any existing school's
entitlement on deploy.

## Decisions
- `School.pioneerGrantedAt` / `pioneerEndsAt` (migration
  `20270413120000_school_pioneer`, roster function 13th revision, CHECK on
  the window). Backfills nothing: not from `earlyAccessGrantedAt`, not from
  the manual `hr`/`branches` switches.
- One entitlement rule for HR, HR payroll and Branches: paid plan OR
  pioneer-active OR manual switch (`resolveEntitlement` in
  `@school-kit/types`, run by `apps/api/src/common/plans/entitlement.ts`).
  The manual switch now reports source `manual`, not `pioneer`.
- `FEATURES_DISABLED=hr`/`branches` still kills only the manual path; paid
  and pioneer bypass it, as paid already did.
- Pioneer lifts nothing else: student caps, `PLAN_FEATURES`,
  `PLAN_ENFORCEMENT` and announcement limits are untouched
  (`docs/modules/plans.md` D6).
- Superadmin mark/end/revoke is transactional and audited
  (`platform_admin.schools.set-pioneer`); reason required to end/revoke;
  re-marking while active does not move the grant stamp; no caller-supplied
  grant date.
- Roster badges pioneer schools; the Manage dialog's Pioneer section sits
  after Plan and names a manual grant that is also on, because ending
  pioneer does not switch it off.

## Stuck on
- Converting existing manual switch grants to pioneer dates (per school,
  operator decision) and the future of the `earlyAccessGrantedAt` marker —
  both left in `docs/deferred.md` under Pricing.

## Tomorrow's first task
- Review the draft PR preview (roster badge, Pioneer section) and decide
  which schools get marked pioneer first.
