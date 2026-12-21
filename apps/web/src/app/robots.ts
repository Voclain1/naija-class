import type { MetadataRoute } from "next";

// The staff app's robots policy (docs/technical-seo.md, "Staff app host").
// Crawl prevention and index prevention are different tools, and this file
// is only the first:
//
//   - The public entry pages — login, signup, forgot-password, the
//     platform-admin login and the Getting started guide
//     (/staff/help/guide, public by link since 2026-08-07 so it can be sent
//     to a school before it signs up) — are deliberately ALLOWED below. They are
//     already discoverable (the marketing site links to signup; the pages
//     returned 200 with no noindex before 2026-11-28), and every page of
//     this app carries the root layout's `robots: noindex, nofollow`
//     metadata. Google can only honour a noindex it is allowed to fetch:
//     a noindex on a robots-blocked URL is never seen, and the URL can
//     linger in the index as a blocked entry indefinitely (Google Search
//     Central, "Block Search Indexing with noindex"). So these pages stay
//     crawlable precisely so their noindex is observed.
//   - Everything else stays disallowed: the signed-in app was never meant
//     to be crawled, and its private routes are protected again by the
//     middleware session gate — an unauthenticated fetch is redirected to
//     the login page and never reaches private HTML. Token-bearing pages
//     (reset-password, invitations) and post-signup pages (onboarding)
//     stay disallowed on purpose: unguessable URLs gain nothing from
//     crawling. The app home stays disallowed too: a plain
//     `Allow: /staff/` would prefix-match the whole app.
//
// Paths are HOST-ROOT paths. This app lives under the /staff basePath, so
// the login page's URL is /staff/login, not /login — writing the
// app-relative path here would match nothing. The render assets are
// allowed so the pages above can be rendered for verification, the same
// reasoning as the portal's own robots file.
//
// This file is served at /staff/robots.txt (the basePath); the host's
// /robots.txt reaches it through the next.config.mjs catch-all redirect
// (307 to /staff/robots.txt, then this file's 200 — crawlers follow
// robots.txt redirects). A direct-200 rewrite at the host root was tried
// in the SEO Sprint 1 corrections and Next.js forbids it: a rewrite with
// basePath: false may only route externally (invalid-external-rewrite),
// which the PR #572 CI build proved on 2026-12-12. Serving it directly at
// the root would be an edge (Caddy/Cloudflare) change — an owner decision,
// not app code.
// At a school's own address, /robots.txt is the PORTAL's file and its
// `Disallow: /staff` there is deliberate and unchanged: the canonical
// staff entry is this host, and school-host staff pages are duplicates.
// The guide is public to READ, not to index (decision 2026-12-21, in line
// with the #572 staff-host policy in docs/technical-seo.md): it carries
// noindex, nofollow metadata — the root layout's, restated on the page
// itself — and it is allowed here for the same reason the entry pages are,
// so a crawler can fetch it, see the noindex, and keep it out of the index
// instead of holding it as a blocked bare URL. Only the guide path is
// allowed; the rest of /staff/help stays disallowed with everything else.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: ["/staff/login", "/staff/signup", "/staff/forgot-password", "/staff/super-admin/login", "/staff/help/guide", "/staff/_next/static/"],
      disallow: "/",
    },
  };
}
