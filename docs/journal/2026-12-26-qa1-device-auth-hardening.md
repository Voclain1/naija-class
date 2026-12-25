# 2026-12-26 — QA1 device/auth hardening (scoped handoff)

Workstream: QA hardening draft PR. Branch `fix/qa1-device-auth-hardening`,
base main `86ce5e5be2237365add91dabff567989ee3b8d36`. Draft only — no merge,
no deploy without maintainer preview and explicit approval. Fictional data
only; no real payments or messages. Open PRs at preflight: #682 (messaging),
#652 (Dependabot), #623 (dashboard identity) — none claims these paths.
Shared surfaces claimed by this branch: one forward migration
(`20270331120000_hr_admin_permissions`, after `20270330120000_hr_core`),
HR service/UI, portal home/student/middleware, teacher nav ordering,
collection CSV export, invoice-adjustment reverse rules, finance
transaction slideover.

## Findings fixed (each verified in code at base first)

1. HR admin permissions: `hr.read`/`hr.manage` reached admin only through
   the seed's PHASE_3 spread; the hr_core migration never granted the
   existing global admin row. Forward idempotent migration appends both
   (dashboard-migration shape, `school_id IS NULL`, per-permission guard).
   Bursar/teacher unchanged.
2. HR tenant links: `managerId`/`userId` were stored unchecked (plain TEXT,
   no FK). Create/update/import now require a same-school manager (never
   self) and a same-school user; other schools' ids read as not found.
   No schema FK in this PR.
3. `extendProbation` accepted any status and dragged ACTIVE/EXITED/
   SUSPENDED back to PROBATION. Now ONBOARDING/PROBATION only, conflict
   otherwise; the slideover hides confirm/extend outside those statuses.
4. HR page: an entitlement/list load failure left `entitlement` null and
   the page on "Loading HR..." forever. It now shows the error with retry.
5. HR employee slideover: previous employee stayed rendered/actionable
   while the next loaded, and a stale fetch could overwrite. Page keys the
   slideover by employeeId; the component also resets on change, guards
   responses by sequence, and renders only the selected employee.
6. Parent portal home: a failed invoice read became `[]`, rendering
   "₦0 / Nothing outstanding". Failures are now null-gated like homework:
   family total only when every child's invoices loaded, otherwise
   "Balance unavailable"; a failed child gets no balance chip.
7. Teacher menu: Dashboard/Profile fell to the 500 priority default and
   teacher families sorted after Examinations & results. Dashboard first,
   My classes and Lesson notes before Examinations & results, Profile
   last; nav-groups spec gains a teacher fixture. Admin order unchanged.
8. Student web: a failed attendance read rendered "No attendance has been
   marked". It is now an error state in the attendance section (profile
   still shows). Login copy aligned to profile/attendance only.
9. Portal middleware: `/announcements` added to PROTECTED (both the portal
   address and `/parents/announcements` on a school address); spec extended.
10. Finance collection CSV: formula-leading text cells (`= + - @`, tab, CR)
    are apostrophe-neutralised; numeric amounts untouched. New spec.
11. Invoice adjustment reverse: self-reverse was allowed for any maker who
    is owner/admin, and `canReverse` offered the form to a bursar maker who
    would be refused. Self-reverse now requires `appliedDirectly`
    (maker = checker, direct discount, password re-auth as before);
    `canReverse` reflects that.
12. Finance transaction slideover: detail fetches had no stale guard and
    the resolve form kept its state across credits. Sequence guard,
    render only the selected transaction, resolve form keyed by detail id.

## Tested vs pending

- Unit tests added/updated: HR probation + tenant-link validation
  (hr.service.spec), teacher nav order (nav-groups.spec), portal
  middleware announcements (middleware.spec), collection CSV
  neutralisation (new collection.service.spec), adjustment
  canReverse/self-reverse incl. bursar maker
  (invoice-adjustment.service.spec).
- CI on the exact PR head is the test evidence (see PR body).
- Pending, not done here: live device pass and authenticated production
  behaviour for every surface above; migration upgrade rehearsal against a
  pre-HR database; H1 (direct-discount idempotency) and H2 (finance totals
  window) are deferred as the next hardening items, deliberately not in
  this PR.

## Risks / rollout

- Migration is additive and idempotent; app rollback does not need it
  reversed (extra admin permissions are the intended end state).
- Reverse-rule tightening can only refuse reversals that maker-checker
  already intended to refuse; direct-discount self-reverse is preserved.
- No health/finance permission gates were widened; roles stay least-access.
