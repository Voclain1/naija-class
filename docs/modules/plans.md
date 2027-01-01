# Plans and student caps

Built 2026-10-11. Owner's instruction: "We are still on early access, full
enforcement can take place later, we can build it now though." So the plan
model, the caps and the place they are checked exist now, and the platform
switch that makes them block stays on warn until the owner changes it.

Not a numbered Phase: it is commercial plumbing, like `earlyAccessGrantedAt`.

## What is published

The marketing site (`schoolkit-landing`, `lib/brand.ts`) is the source of the
plans and prices:

| Plan | Price per term | Students |
|---|---|---|
| Free | ₦0 | up to 100 |
| Starter | ₦45,000 | up to 200 |
| Growth | ₦90,000 | up to 600 |
| Professional | ₦180,000 | up to 1,200 |
| Enterprise | custom | by agreement |

Pioneer offer: the first 50 schools keep Free forever, get one term free on a
paid plan, and keep today's prices for life.

## Decisions

### D1. A plan is a column on the school, and only the operator sets it

`School.plan` (`SchoolPlan` enum: `FREE`, `STARTER`, `GROWTH`, `PROFESSIONAL`,
`ENTERPRISE`), default `FREE`, and `School.studentCapOverride` (nullable int).
Set from the platform admin's Manage dialog
(`PATCH /platform-admin/schools/:schoolId/plan`, audited as
`platform_admin.schools.set-plan`). A school cannot change its own plan: there
is no billing yet, so a plan is what the operator agreed with the school.

The override is for deals: an Enterprise school's agreed size, or a promise
made to a pioneer school. Null means the plan's own cap. Enterprise with no
override has no cap.

Prices are **not** stored in the app. Nothing here bills; the marketing site
stays the one place a price is written. When billing is built it brings
prices in, in kobo.

### D2. What counts toward the cap: students on the roll

Students whose status is `ACTIVE`, `INACTIVE` or `SUSPENDED`. `WITHDRAWN` and
`GRADUATED` do not count, so a school never has to delete old records to stay
inside its plan.

### D3. One platform switch: warn or enforce

`PLAN_ENFORCEMENT` on `school-kit-api`: `warn` (the default, and what
production runs during early access) or `enforce`. Anything else reads as
`warn`.

- **warn:** nothing is blocked. Owners and admins see the plan, the count and
  the cap on Settings → Plan, and a notice on the Students page at 90% of the
  cap and over it.
- **enforce:** adding students past the cap is refused with 403
  `PLAN_STUDENT_LIMIT`, and a message naming the plan and the cap. Checked at
  the four places students are created:
  - adding one student (`POST /students`);
  - the bulk add grid (`POST /students/bulk`, 2026-10-12): the whole batch
    is checked, so a batch that would pass the cap adds nobody;
  - committing a CSV import (`POST /imports/:jobId/commit`): the whole
    import's valid rows are checked when the commit is asked for, so an
    import is refused rather than half done;
  - committing a scanned register (`POST /student-scan/:jobId/commit`).

  Existing students, and everything else in the app, keep working. Nothing
  becomes read-only.

The switch is platform-wide and not per school, deliberately: enforcement is
switched on once, when early access ends, for everyone. A school that must be
treated differently gets a cap override (D1), which is visible and audited,
rather than a quiet exemption flag.

The check counts and then inserts without a lock, so two admins adding the
last place at the same moment can both succeed. That is accepted: a cap one
student over is not worth a table lock on every student insert, and the
published terms move a school up "from the following billing period" anyway.

### D4. What is not built

- **Other feature limits by plan.** The published plans also differ in
  parent communication, staff management, the finance dashboard, API access
  and so on. Only report cards (D5) are limited; the rest needs its own plan,
  once the owner confirms the feature list is final.
- **Billing.** No invoices to schools, no Paystack subscription. The pioneer
  "one term free" is still honoured by the operator: pioneer status (D6)
  records the period, but nothing bills or counts a free term against it.
- **Automatic plan changes.** A school over its cap is shown the notice; the
  operator moves it up.

### D5. Complete standard reports on Free; design customisation on paid plans

Owner's revised decision, 2026-11-06, supersedes the October 11 restrictions.
Every plan includes the school's identity and logo, student identity/photo,
configured assessment components and maxima, grades and grading key, totals,
class size, positions, attendance, cumulative results, promotion, typed
comments, affective and psychomotor ratings, signatory names, signature/stamp
spaces and next-term date. Unknown observations remain “Not recorded”. The
school's position switches continue to control paper and family screens on
**every** plan. See `complete-report-cards.md` for entry and approval details.

| Feature key | Included from | Behaviour |
|---|---|---|
| `reportCardPositions` | Free | Class/subject positions and cumulative results; still follows the school's visibility switches |
| `reportCardBranding` | Starter | Standard/classic/compact templates, report colour, sans/serif type, text watermark and up to eight custom text fields; Free uses the standard template with its own school identity and SchoolKit attribution |
| `aiReportComments` | Starter | AI drafting only; manually written comments remain free and human approval is always required |

Paid restrictions apply under `PLAN_ENFORCEMENT=enforce`; under `warn`, early
access continues to make those features available. This change does not alter
AI budgets, consent, approval gates or student caps.

**PDFs are frozen when rendered.** A design or plan change applies to the next
render, never by rewriting an existing artifact in the background. Each job
carries the API's enforcement setting. Logos and student photos are embedded
from canonical tenant storage keys, outside the database transaction; arbitrary
stored image URLs are never fetched by the document.

### D6. Pioneer status is a dated period on the school (Phase A)

`School.pioneerGrantedAt` / `pioneerEndsAt` (migration
`20270413120000_school_pioneer`, backfills nothing), set only by the operator
from the Manage dialog's Pioneer section
(`PATCH /platform-admin/schools/:schoolId/pioneer` — mark / end / revoke,
transactional, audited as `platform_admin.schools.set-pioneer`, reason
required to end or revoke). Both null = not pioneer; a null end is
open-ended; the end instant is exclusive; re-marking while active does not
move the grant stamp.

A pioneer-active school is entitled to **HR core (with payroll) and
Branches** on the Free plan. The one rule, shared by all three callers
(`resolveEntitlement` in `@school-kit/types`, run by
`apps/api/src/common/plans/entitlement.ts`): **paid plan OR pioneer-active OR
manual feature switch**, reported as source `paid` / `pioneer` / `manual` /
`none`. Before Phase A the manual `hr`/`branches` switch reported as
`pioneer`; it now reports as `manual`, so the roster and audit can answer
"why is this school entitled".

Boundaries, deliberate:

- Pioneer does **not** lift student caps, `PLAN_FEATURES` or announcement
  limits, and does not change `PLAN_ENFORCEMENT`. Caps and plan features
  stay governed by D1–D5.
- Pioneer is independent of `earlyAccessGrantedAt` (the inert "who was here
  early" marker) and of the manual `hr`/`branches` switches: marking,
  ending or revoking one never touches the others. Ending pioneer does not
  switch a manual grant off — the Manage dialog names a manual grant that
  is also on.
- `FEATURES_DISABLED=hr` / `=branches` kills only the manual path. Paid and
  pioneer schools bypass it, exactly as paid plans already did; it is not a
  full HR/Branches kill.
- Nothing is backfilled or auto-converted: existing switch grants keep
  working as manual grants until an operator marks the school pioneer and
  turns the switch off. Converting them is a later, per-school decision.

## Surfaces

| Surface | Who | What |
|---|---|---|
| `GET /schools/me/plan` | owner, admin | `{ plan, label, studentCap, studentsOnRoll, enforcement, status, features }`, where status is `ok`, `near` or `over`, and each feature says whether the plan includes it and whether the school has it now |
| Settings → Plan (`/settings/plan`) | owner, admin | the same, in words |
| Students page notice | owner, admin | at `near` and `over`; on the website and, since 2026-10-14, on the app's Students screen (`PlanNotice`, the same sentences) |
| `PATCH /platform-admin/schools/:schoolId/plan` | platform admin | `{ plan, studentCapOverride }` |
| `PATCH /platform-admin/schools/:schoolId/pioneer` | platform admin | `{ action: "mark" \| "end" \| "revoke", endsAt?, reason? }` (D6) |
| `platform_admin_list_schools()` | platform admin | adds `plan`, `student_cap_override`, `students_on_roll`; 13th revision appends `pioneer_granted_at`, `pioneer_ends_at` |

## Switching enforcement on

1. Make sure every school is on the right plan in the platform admin, with
   overrides for any deals. The roster shows students on the roll against
   each cap.
2. Tell schools that are over, before switching.
3. `flyctl secrets set PLAN_ENFORCEMENT=enforce -a school-kit-api`.
4. To undo: set it back to `warn`. Nothing is stored by the switch.

## Phase B (2027-01-01, Voclain decisions)
Paid/Pioneer-active: HR/payroll, Branches, report branding + AI comments/marking,
section settlement routing, CBT (create/update/publish; reads/results/delivery
never stranded), AI assistant (model/voice; pilot switches still apply).
Store is FREE. Free core unchanged; email/in-app free, SMS/WhatsApp by use.
Pioneer: no student cap in free term, announcement quota at Professional tier,
locked plan/price stored at marking and honoured after expiry, reminders at
30/14/7 days and expiry (PIONEER_REMINDERS_ENABLED=true arms sending; default
off). Plan/Pioneer status always visible to owner/admin (sidebar chip +
Settings → Plan). New gates bite only under PLAN_ENFORCEMENT=enforce;
production stays warn until operator flips it after marking + notice.
Existing data is never deleted; expired Pioneer drops to plan/Free limits.
