# 2026-12-13 — PR #572 maintainer amendment: operator-only classification

The maintainer approved the durable operator-controlled
`School.isInternalTestSchool` flag in principle and amended the policy:
**no school is classified automatically** — not from its slug, and not
from `aiDataClassification = 'FICTIONAL'` alone. Classification happens
only through an explicit operator action after owner verification, and a
legitimate school's search eligibility must be restorable without
renaming it. This entry records what changed in PR #572
(`feat/seo-sprint-1-technical`, base `main` `f23d7b0`); the PR stays
draft, unmerged and undeployed, and the migration remains unapplied
anywhere.

Changes:

- **Migration `20270302120000_school_internal_test_school` backfills
  nothing.** The FICTIONAL + slug-pattern backfill is removed; every
  existing school keeps `is_internal_test_school = false` and its exact
  current search state. Header documents the amendment, rollback
  (recreate the 11th-revision `platform_admin_list_schools()`, drop the
  column) and deployment order. Amending is safe: the migration has never
  been applied.
- **Slug safety net removed from the decision.**
  `schoolSearchEligibility` reads only lifecycle state and the operator
  flag. The slug patterns survive as `slugSuggestsInternalTestSchool`, an
  inventory suggestion for owner verification that no eligibility code
  consumes. This is what makes restore work: under the net, a legitimate
  `test-academy` could never return to search without a rename. The cost
  is deliberate — an unflagged throwaway school stays indexable until an
  operator verifies and flags it.
- **Endpoint requires a reason in both directions.**
  `PATCH /platform-admin/schools/:schoolId/internal-test` now takes
  `{ isInternalTestSchool, reason }`; the reason (the owner-verification
  record) is written to the audit log with from/to. Clearing the flag is
  the restore path, same slug throughout. No in-repo caller existed, so
  no client breaks; the contract change is called out in the PR body.
- **Virgo identity resolved from repo evidence, classification still
  owner-verified.** `docs/deferred-archive.md` (2026-08-16 read-only
  production query, updated 2026-10-05/06) records two distinct tenants
  named "Virgo Fidelis Montessori School": `virgo-fidelis-school` (the
  real, populated school) and `virgo` (the near-empty duplicate, decided
  test data). They are not the same tenant. Neither is classified by
  this PR: `virgo-fidelis-school` must not be flagged on its name, and
  `virgo` is flagged only if the operator re-verifies that row at deploy
  time — it then stays functional and unindexed, never suspended or
  deleted by this policy.
- **Tests added.** PostgreSQL-backed sitemap filtering + endpoint
  flag/restore/audit/reason cases in `platform-admin-access.spec.ts`
  (including a FICTIONAL, test-slug school staying indexable until
  flagged); a populated-baseline migration rehearsal
  (`internal-test-migration-rehearsal.spec.ts`: scratch database, all 241
  deployed-baseline migrations, fictional schools, amended migration
  applies with no backfill and function permissions preserved, documented
  rollback restores the baseline shape); Playwright served-response
  coverage (`e2e/tests/seo-search-eligibility.spec.ts`: served noindex,
  sitemap index and per-school sitemap, staff robots 307→200 chain, auth
  pages crawlable for noindex, private routes gated, restore).
  `docs/technical-seo.md` updated to the amended policy.

Coordination: shared files claimed by this PR are listed in its body
(schema/migration, platform-admin DTO/service/controller, slug policy,
portal/web SEO surfaces, `CLAUDE.md` inventory row, e2e). Finance 2.0,
core workspace and guardian checkout (Codex) are untouched;
`schoolkit-landing` is out of scope; no production Cloudflare/Caddy
change. Still owner decisions: per-school flagging from the verified
read-only inventory after deploy, the Cloudflare single-hop proposal,
URL-level GSC exports, and merge/deploy approval itself.
