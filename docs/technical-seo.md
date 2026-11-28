# Technical SEO

How search engines see SchoolKit, what is indexable, and the rules that keep
it that way. Written in Sprint 1 (2026-11-28) from a live audit of production
and both repositories; keep it current when any surface below changes.

## The surfaces

| Host | Served by | What it is |
| --- | --- | --- |
| `schoolkit.ng` (+ `www`) | `schoolkit-landing` (separate repo) | Marketing site: home, features, pricing, blog, tools, legal pages. Its own `robots.txt` and `sitemap.xml` (41 URLs at audit). |
| `app.schoolkit.ng` | `apps/web` (this repo) | Staff app. Authenticated; not a search surface. Layout metadata is `noindex, nofollow` and `src/app/robots.ts` disallows the whole host (both since 2026-11-28; before that the host's `/robots.txt` redirected to a 404 and its pages carried no robots policy). |
| `portal.schoolkit.ng` | `apps/portal` (this repo) | Parent portal **and** every school's public website host. Host-aware `robots.txt` and `sitemap.xml`. |
| `<code>.schoolkit.ng` | `apps/portal` + `apps/api` (this repo) | One school's public website: front page, `/news`, `/gallery`, `/apply`, `/results`, plus its signed-in `/parents` and `/staff` areas. |
| `api.schoolkit.ng` | `apps/api` | API only. Never indexed. |

The canonical marketing origin is `https://schoolkit.ng` (non-www, https).
Each school's canonical address is its own `https://<code>.schoolkit.ng/`;
the same pages under `portal.schoolkit.ng/school/<code>` canonicalise to it
(`apps/portal/src/lib/school-seo.ts`).

## Indexing policy

**Indexable, on purpose**

- Marketing pages and blog posts on the apex (landing repo).
- A school's front page, news list and posts, gallery, admission form
  (while admissions are open) and result checker (while in use) — metadata
  in `apps/portal/src/lib/school-seo.ts`, sitemap membership decided by the
  API (`SchoolWebsitePublicService.sitemap`), which lists only what the
  page itself shows.

**Never indexable**

- Parent, staff, student and admin areas; admission tracking links
  (`/apply/<code>/track`); previews (`?preview=`); CBT (`apps/cbt` sets
  `robots: { index: false, follow: false }`); anything behind a session.
- The portal root and its signed-in pages: `portalRobotsTxt` allows only
  `/school/`, `/apply/`, `/result-checker/`, sitemap and render assets,
  then `Disallow: /`.
- A school host allows its public pages and disallows `/parents`,
  `/staff`, `/apply/track` and previews (`schoolRobotsTxt`).
- Private content is protected by authentication and tenant isolation
  first; robots and `noindex` are only a second layer. Never weaken auth
  or a robots rule to chase indexing.

## School lifecycle and search

| School state | Public pages | In sitemap index |
| --- | --- | --- |
| `ONBOARDING` | Served (setup/preview) | No — index lists `ACTIVE` only |
| `ACTIVE`, not suspended | Served, indexable | Yes |
| Suspended (`suspendedAt`) | 404 on every public surface | No |
| Deletion started (`deletionStartedAt`) | 404 (since 2026-11-28) | No (since 2026-11-28) |
| Deleted (row gone) | 404 | No |
| Internal test/demo school | Served (QA needs it) | **No** (since 2026-11-28) |

The sitemap index is `GET /school-addresses/sitemap-index`, built by
`listPublicSchoolCodes` (`apps/api/src/common/slug/school-code.ts`): the
live-school filter is `status: "ACTIVE", suspendedAt: null,
deletionStartedAt: null` — the same filter the messaging paths use — plus
`isInternalTestSchoolSlug`, which excludes the slug prefixes the team uses
for throwaway schools (`test-`, `demo-`, `schoolkit-test-`, `db-check-`,
and the bare `test`/`demo`). Before Sprint 1 the index had no deletion or
test-school exclusion: on 2026-11-28 it listed ~130 sitemaps including
`test-school`, `test-school-nigeria`, `schoolkit-test-school` and
`db-check-1785792821`, whose pages are one-word placeholders — a concrete
contributor to "Crawled — currently not indexed" in Search Console.

Operators: the durable fix for a throwaway school is to suspend or delete
it; the slug filter is a safety net, not a registry. If a real school's
slug ever matches a pattern, rename the school (Settings → school address)
rather than widening the patterns.

## Canonicals, redirects, sitemaps

- Tenant pages: canonical, Open Graph URL and JSON-LD all use the school's
  own address from the API (`schoolSeoUrls`), never the portal path.
- A school host's `robots.txt` names its sitemap at the canonical address
  (`schoolAddressUrl`, https + configured domain), not at the scheme/host
  the request arrived with.
- Sitemap `lastmod` is the school's own `updatedAt` / post dates — never
  the crawl date, never fabricated.
- Apex www→non-www and http→https are enforced at the edge
  (Cloudflare/Caddy), not in app code. Verify after any proxy change:
  `https://www.schoolkit.ng/<path>` must 301 to the same path on
  `https://schoolkit.ng`, in one hop, and tenant/app subdomains must never
  be redirected to the apex.

## Known follow-ups outside this repo (from the Sprint 1 audit)

The marketing surface lives in `schoolkit-landing`; these confirmed
defects belong to a sprint there, not to this repo:

- One identical meta description is served on every sampled marketing
  page (home, pricing, features, tools, about, blog, posts).
- A `Product` JSON-LD block with a ₦0 offer is templated onto pages
  including `/pricing` and blog posts; blog posts surface no `Article`
  schema. Never add ratings, review counts or prices that are not the
  page's own real data.
- Marketing hero headings appear to render as H2 with no H1 (blog
  template is correct) — confirm in raw HTML before changing.
- The apex sitemap's freshest `lastmod` was 2026-10-21 at audit; the
  `/demo` page is in the sitemap — decide whether a demo page belongs in
  the index at all.

## Verifying a change

1. `pnpm --filter @school-kit/portal test` and the API slug/website specs
   (`school-code.spec.ts`, `school-seo.spec.ts`,
   `school-website.service.spec.ts`) pass.
2. On a school host: `/robots.txt` disallows `/parents`, `/staff`,
   `/apply/track`; `/sitemap.xml` lists only pages the site shows.
3. On the portal host: `/sitemap.xml` is an index with no test/demo or
   deletion-started school; `/robots.txt` ends in `Disallow: /` with the
   public allows above it.
4. A suspended or deletion-started school's front page and sitemap
   return 404.
5. Search Console: resubmit `https://portal.schoolkit.ng/sitemap.xml`
   and `https://schoolkit.ng/sitemap.xml` after deploy, and watch the
   Page indexing report — do not claim improvement until Google reports
   it.
