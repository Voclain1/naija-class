# Technical SEO

How search engines see SchoolKit, what is indexable, and the rules that keep
it that way. Written in Sprint 1 (2026-11-28) from a live audit of production
and both repositories, and corrected the same day after independent review —
where the first version of this document overstated audit findings about the
marketing site, the corrected wording is in "Follow-ups in the landing repo"
below. Keep this document current when any surface below changes.

## The surfaces

| Host | Served by | What it is |
| --- | --- | --- |
| `schoolkit.ng` (+ `www`) | `schoolkit-landing` (separate repo) | Marketing site: home, features, pricing, blog, tools, legal pages. Its own `robots.txt` and `sitemap.xml` (41 URLs at audit). |
| `app.schoolkit.ng` | `apps/web` (this repo) | Staff app. Authenticated; not a search surface. Every page carries the root layout's `noindex, nofollow` metadata, and `src/app/robots.ts` implements the crawl-vs-index policy in "Staff app host" below (both since 2026-11-28; before that the host's `/robots.txt` redirected to a 404 and its pages carried no robots policy). |
| `portal.schoolkit.ng` | `apps/portal` (this repo) | Parent portal **and** every school's public website host. Host-aware `robots.txt` and `sitemap.xml`. |
| `<code>.schoolkit.ng` | `apps/portal` + `apps/api` (this repo) | One school's public website: front page, `/news`, `/gallery`, `/apply`, `/results`, plus its signed-in `/parents` and `/staff` areas. |
| `api.schoolkit.ng` | `apps/api` | API only. Never indexed. |

The canonical marketing origin is `https://schoolkit.ng` (non-www, https).
Each school's canonical address is its own `https://<code>.schoolkit.ng/`;
the same pages under `portal.schoolkit.ng/school/<code>` canonicalise to it
(`apps/portal/src/lib/school-seo.ts`).

## Crawl prevention is not index prevention

Two different tools, and confusing them is how pages leak into the index:

- **robots.txt** controls *crawling*. A crawler told not to fetch a URL
  never sees anything on that page — including a `noindex` on it. A
  blocked URL can still appear in search results as a bare link (from
  other pages' links to it), and a `noindex` behind a block is never
  honoured. (Google Search Central, "Block Search Indexing with
  `noindex`".)
- **`noindex`** (robots metadata, or an `X-Robots-Tag` header) controls
  *indexing*, and only works on pages a crawler may fetch.

So: a page that must stay out of the index **and** can be public (a login
page, a test school's front page) is served crawlable with `noindex`. A
page that must stay *private* is protected by authentication and tenant
isolation first; robots and `noindex` are only a second layer. Never
weaken auth or a robots rule to chase indexing. This codebase uses
`noindex` via page metadata everywhere; `X-Robots-Tag` headers are not
used anywhere in the repo (no header infrastructure exists) and are not
needed while every noindex decision is made where the page's metadata is
built.

## School indexing policy

One decision, made once, in the API:
`schoolSearchEligibility` (`apps/api/src/common/slug/school-code.ts`)
returns one of three outcomes for a school, and every public surface
follows it:

| Outcome | Which schools | Public pages | Sitemaps | Page metadata |
| --- | --- | --- | --- | --- |
| `INDEXABLE` | Real schools, `ACTIVE`, not suspended, not deleting | Served | In the portal sitemap index; per-school sitemap served | `index, follow` |
| `NOINDEX_FUNCTIONAL` | Internal test schools; `ONBOARDING`; `ARCHIVED` | Served exactly as before — sign-in, parents, admissions, result checking, previews all work | Out of the sitemap index; per-school sitemap answers 404 | `noindex, follow` |
| `RESTRICTED` | Suspended (`suspendedAt` set); deletion started (`deletionStartedAt` set) | 404 on every public surface — front page, website pages, admissions, result checker | Out of the index; per-school sitemap 404 | — (no page is served) |

A deleted school (row gone) answers 404 everywhere, as a school that
never existed does. There is no deletion tombstone, so a 410 is not
distinguishable and is deliberately not attempted.

How the surfaces consume it:

- The sitemap index (`GET /school-addresses/sitemap-index`,
  `listPublicSchoolCodes`) lists `INDEXABLE` schools only.
- The front-page DTO (`SchoolPublicService`) carries the decision as
  `seo.indexable`; the portal ANDs it into every robots decision it makes
  for the school — front page, news, gallery and posts
  (`pageMetadata` in `apps/portal/src/lib/school-seo.ts`), the admission
  form and the result checker (their layouts). The portal never re-derives
  a school's state itself.
- News, gallery, admission and result-checker pages are served on both
  tenant hosts (the school's own address and
  `portal.schoolkit.ng/school/<code>`); both render the same metadata
  from the same DTO, so the two hosts can never disagree about a school's
  index state. Canonicals always name the school's own address.
- The website service (`SchoolWebsitePublicService`) applies the policy
  in its one school gate: `RESTRICTED` 404s every page, and the
  per-school sitemap additionally requires `INDEXABLE`.

**The internal-test classification is operator-only** (maintainer
amendment, 2026-12-13). The durable signal is the operator-set
`School.isInternalTestSchool` column (default `false`, migration
`20270302120000_school_internal_test_school`), toggled only through
`PATCH /platform-admin/schools/:schoolId/internal-test` — a reason is
required in both directions and written to the audit log — and read
through `platform_admin_list_schools()`. Flagging a school changes only
its search state — never its access, name or data — and clearing the
flag **restores a legitimate school's search eligibility under its
existing slug, with no rename**.

Nothing classifies a school automatically. The migration backfills
**nothing**: every existing school keeps the flag `false` and its exact
current search state, and flagging after deploy is a separate per-school
operator decision from a verified inventory. In particular:

- **Slug shapes never classify.** `slugSuggestsInternalTestSchool`
  (`test-`, `demo-`, `schoolkit-test-`, `db-check-` prefixes and the bare
  `test`/`demo`) is an inventory suggestion — a prompt to verify a school
  with its owner — and is not an input to `schoolSearchEligibility`. A
  real school can legitimately hold a slug like `test-academy`; under the
  earlier safety-net design it could never have been restored without a
  rename, which is why the net was removed. The cost is deliberate: an
  unflagged throwaway school stays indexable until an operator verifies
  and flags it.
- **`aiDataClassification = 'FICTIONAL'` never classifies either.** It is
  an AI-release governance scope, not a search signal; the two fields
  must never drive each other. A fictional-data pilot is flagged through
  the same operator endpoint, after the same owner verification, as any
  other test tenant — and stays fully functional once flagged, never
  suspended or deleted by anything in this policy.

Before this policy (Sprint 1, 2026-11-28) the index excluded nothing but
suspended schools: it listed ~130 sitemaps including `test-school`,
`test-school-nigeria`, `schoolkit-test-school` and
`db-check-1785792821`, whose pages are one-word placeholders — a concrete
contributor to "Crawled — currently not indexed" in Search Console. The
first Sprint 1 fix excluded those slugs from the index only; sitemap
removal alone does not stop indexing (a linked page is still crawled and
indexed), which is why the policy above now also governs page metadata
and the per-school sitemaps.

## Staff app host

`app.schoolkit.ng` is not a search surface, but its entry pages are
public and discoverable, so the two tools are split deliberately
(`apps/web/src/app/robots.ts`, served at `/staff/robots.txt`; the host's
`/robots.txt` reaches it through the `next.config.mjs` catch-all redirect
— 307, then a 200; crawlers follow robots.txt redirects. A direct-200
rewrite at the host root is not available in Next.js: a rewrite with
`basePath: false` may only route externally, which PR #572's CI build
proved on 2026-12-12. Direct root serving would be an edge
(Caddy/Cloudflare) change and an owner decision):

- **Crawlable, so their `noindex` is seen:** `/staff/login`,
  `/staff/signup`, `/staff/forgot-password`, `/staff/super-admin/login`,
  `/staff/help/guide`, and the render assets under
  `/staff/_next/static/`. Every page of the
  app carries the root layout's `robots: { index: false, follow: false }`
  metadata; allowing the fetch is what lets Google honour it and drop
  these URLs from the index instead of holding them as blocked entries.
- **Disallowed:** everything else (`Disallow: /`). The app home is not
  allowed either — a plain `Allow: /staff/` would prefix-match the whole
  app. Token-bearing pages (`reset-password`, invitations) and
  post-signup pages (`onboarding`) stay disallowed on purpose:
  unguessable URLs gain nothing from crawling.
- Private routes are protected by the middleware session gate first: an
  unauthenticated fetch is redirected to the login page and never reaches
  private HTML. Robots rules are the second layer, never the protection.
- **The help guide decision (2026-12-21): public to read, not to index.**
  `/staff/help/guide` is deliberately reachable without sign-in (since
  2026-08-07) so it can be sent to a school before it registers — that is
  a sharing decision, not a search one. It is not marketing copy and the
  staff host is not a search surface, so it stays `noindex, nofollow`
  (restated in the page's own metadata, not left to the root layout
  alone) and is crawlable in robots.txt for the entry-page reason above:
  a crawler that may fetch it sees the noindex and drops it, where a
  blocked guide could linger as a bare URL. Only the guide path is
  allowed; the rest of `/staff/help` stays disallowed. If the guide ever
  becomes public marketing content, that belongs on `schoolkit.ng` in the
  landing repo, not by indexing the app host.

Two deliberate divergences not to "fix": at a school's own address the
portal's robots file disallows `/staff` (the canonical staff entry is
this host; school-host staff pages are duplicates), and the CBT app's
robots stance is its own (`apps/cbt` sets `noindex, nofollow` metadata
and has no robots file).

## Canonicals, redirects, sitemaps

- Tenant pages: canonical, Open Graph URL and JSON-LD all use the school's
  own address from the API (`schoolSeoUrls`), never the portal path.
- A school host's `robots.txt` names its sitemap at the canonical address
  (`schoolAddressUrl`, https + configured domain), not at the scheme/host
  the request arrived with.
- Sitemap `lastmod` is the school's own `updatedAt` / post dates — never
  the crawl date, never fabricated.
- Apex www→non-www and http→https are enforced at the edge
  (Cloudflare/Caddy), not in app code. Known state at audit:
  `http://www.schoolkit.ng/<path>` takes **two** hops (308 to
  `https://www…`, then 301 to the apex). A proposal to collapse it to one
  hop with a single Cloudflare redirect rule — hostname-exact, so tenant,
  app and API hosts and webhook paths can never match — is recorded in
  the Sprint 1 workspace (`edge-redirect-proposal.md`); it is an edge
  change, needs owner approval, and does not block anything in this repo.
  After any edge change, verify: `https://www.schoolkit.ng/<path>` 301s
  to the same path on `https://schoolkit.ng` in one hop, query strings
  survive, and tenant/app subdomains are never redirected to the apex.

## Follow-ups in the landing repo

The marketing surface lives in `schoolkit-landing`; work there belongs to
a sprint in that repo, not to this one. Status below separates what the
Sprint 1 audit **confirmed** against live pages and raw HTML from what it
**disproved** and what remains **unverified** — the first version of this
section stated the first three items as confirmed defects; the
independent review showed they are not, and they are corrected here so
nobody builds a sprint on them.

**Confirmed (minor):**

- The `Organization` JSON-LD's `sameAs` array is empty — no social/profile
  links are declared.
- The blog index's `og:url` is relative (`/blog`) while other pages use
  absolute URLs.

**Disproven — do not re-audit as defects:**

- "One identical meta description on every marketing page." The landing
  codebase has a per-page metadata system (feature-page
  `seoTitle`/`seoDescription` fields; blog frontmatter descriptions), so
  the claim as stated does not hold. Whether every *live* page actually
  serves a distinct description is **unverified** — settle it by fetching
  each live page's `<meta name="description">` before proposing any
  metadata work.
- "Marketing pages have no H1." The live homepage's raw HTML contains
  exactly one H1. Inner-page templates (features/pricing/tools) are
  **unverified** — check each template's raw HTML.
- "Blog posts surface no Article schema; a Product JSON-LD with a ₦0
  offer is templated onto pages." The homepage's raw HTML carries a
  `FAQPage` block, and the code emits `BlogPosting` for posts and
  `FAQPage` for the homepage, features and pricing; the price-bearing
  block is `SoftwareApplication` with the real plan offers (Free ₦0,
  ₦45,000, ₦90,000, ₦180,000) — there is no `Product`-typed block. Live
  rendering of the post-level schema is **unverified**.

**Confirmed facts, decision still open:**

- The apex sitemap's freshest `lastmod` was 2026-10-21 at audit, and
  `/demo` is listed in the sitemap — whether a demo page belongs in the
  index is a product decision for the landing sprint.

## Verifying a change

1. The portal suite (`pnpm --filter @school-kit/portal test`), the web
   suite (which pins the staff robots policy in
   `src/app/robots.spec.ts`), the API suites — including
   `school-code.spec.ts` (the eligibility truth table),
   `school-seo.spec.ts`, the Postgres-backed sitemap/endpoint cases in
   `platform-admin-access.spec.ts`, and the populated-baseline migration
   rehearsal `internal-test-migration-rehearsal.spec.ts` — and the
   Playwright served-response spec `e2e/tests/seo-search-eligibility.spec.ts`
   pass in CI.
2. On a school host: `/robots.txt` disallows `/parents`, `/staff`,
   `/apply/track` and names the sitemap at the canonical address;
   `/sitemap.xml` lists only pages the site shows.
3. On the portal host: `/sitemap.xml` is an index with no
   operator-flagged internal-test, onboarding or deletion-started school
   (an unflagged school is listed whatever its slug — classification is
   the operator's, after owner verification); `/robots.txt` ends in
   `Disallow: /` with the public allows above it.
4. A suspended or deletion-started school's front page, sitemap,
   admission form and result checker return the restricted response
   (404 / unknown-school); a flagged test school's front page still
   serves, with `noindex` metadata, and its sitemap 404s; clearing the
   flag restores it to the index under the same slug.
5. On the staff host: `/robots.txt` redirects (307) to
   `/staff/robots.txt`, which answers 200 with the entry pages allowed;
   `/staff/login` serves with its `noindex` metadata; an unauthenticated
   private URL still redirects to login.
6. Search Console: resubmit `https://portal.schoolkit.ng/sitemap.xml`
   and `https://schoolkit.ng/sitemap.xml` after deploy, and watch the
   Page indexing report — do not claim improvement until Google reports
   it.
