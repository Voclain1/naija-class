# 2026-12-12 — SEO Sprint 1 (PR #572) reconciliation

PR #572 (`feat/seo-sprint-1-technical`, head `731200b` since 2026-11-28) was
reconciled against current `main` (`f23d7b0`) by merging `main` in — no
rebase, no force-push — and applying the independent-review corrections that
had been implemented locally on 2026-11-28 but never pushed (the GitHub
write approval timed out).

What the corrections add, on top of Sprint 1's sitemap hygiene:

- One eligibility policy, `schoolSearchEligibility` (INDEXABLE /
  NOINDEX_FUNCTIONAL / RESTRICTED), consumed by the sitemap index, the
  front-page DTO (`seo.indexable`), the website gate and per-school
  sitemap, admissions and the result checker. Test/demo, ONBOARDING and
  ARCHIVED schools stay fully functional but noindex; suspended and
  deletion-started schools 404 on every public surface; deleted schools
  404 (no tombstone, so no 410).
- A durable operator classification, `School.isInternalTestSchool`
  (default false), toggled through the audited
  `PATCH /platform-admin/schools/:schoolId/internal-test` and read through
  `platform_admin_list_schools()` (12th revision). The slug patterns stay
  as a safety net only. Migration
  `20270302120000_school_internal_test_school` — renumbered during this
  reconciliation because `20270126120000` was taken on `main` by
  `admission_assessment_result` while the PR sat — documents its backfill
  (FICTIONAL schools + the exact slug patterns), rollback and deployment
  order in its header. It has NOT been applied anywhere; the backfill is
  an owner decision before merge/deploy.
- Staff host robots policy split by crawl-vs-index: public auth pages
  stay crawlable so their layout `noindex` is honoured, everything else
  disallowed. The host's `/robots.txt` reaches the policy through the
  catch-all redirect (307 to `/staff/robots.txt`, then 200): the
  corrections' direct-200 rewrite is forbidden by Next.js
  (`basePath: false` rewrites may only route externally), which this
  reconciliation's first CI build proved; direct root serving would be
  an edge change and an owner decision. Private routes remain behind
  the middleware session gate.
- Regression tests: eligibility truth table, portal metadata noindex,
  portal robots route handler, staff robots exact allow-list.

Still owner decisions, unchanged by this reconciliation: approve the
migration backfill rules; whether `virgo` and `virgo-fidelis-school` are
the same tenant (do not flag the latter on its name); confirm the
read-only suspected-test-schools inventory; the Cloudflare single-hop
redirect proposal (edge change, not applied, does not block this PR).
Nothing was merged or deployed; no school was suspended, deleted, renamed
or reclassified in production.
