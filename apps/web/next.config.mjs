import { fileURLToPath } from "node:url";

import { withSentryConfig } from "@sentry/nextjs";

import { sessionCookieConfigProblem } from "./session-cookie-config.mjs";

// Refuse a production build that would sign every member of staff out — see
// session-cookie-config.mjs.
const sessionCookieProblem = sessionCookieConfigProblem(process.env);
if (sessionCookieProblem) {
  throw new Error(`Staff session cookie misconfigured: ${sessionCookieProblem}`);
}

// Self-hosted image (infra/vps/Dockerfile.next) builds with NEXT_OUTPUT=standalone:
// a minimal server traced from the monorepo root, so workspace packages are
// included. Unset on Vercel, so its builds are unchanged.
const standalone =
  process.env.NEXT_OUTPUT === "standalone"
    ? { output: "standalone", outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)) }
    : {};

// The staff app lives at /staff (docs/modules/school-hosted-apps.md): at
// app.schoolkit.ng/staff, and at each school's own address, where the portal
// forwards /staff here. src/lib/base-path.ts reads it back for the paths Next
// does not prefix itself.
const BASE_PATH = "/staff";

/** @type {import('next').NextConfig} */
const nextConfig = {
  ...standalone,
  reactStrictMode: true,
  basePath: BASE_PATH,
  // Every older address (app.schoolkit.ng/dashboard, an invitation link sent
  // before the move, a bookmark) still works: it is sent to the same page
  // under /staff, query string and method kept (307).
  async redirects() {
    return [
      { source: "/", destination: BASE_PATH, basePath: false, permanent: false },
      // robots.txt is excluded since the SEO Sprint 1 corrections: the
      // rewrite below serves the staff app's robots policy at the host
      // root directly. The exclusion is load-bearing — redirects are
      // evaluated before rewrites in Next, so without it the rewrite
      // never runs and /robots.txt keeps its 307 hop.
      { source: "/:path((?!staff(?:/|$)|robots\\.txt$).*)", destination: `${BASE_PATH}/:path`, basePath: false, permanent: false },
      // The staff list's own pages were /staff/… before the move, and now sit
      // at /staff/staff/…. The older forms of those that cannot be pages of
      // their own under /staff (no route is called /invite, /import or an id)
      // still lead there. Plain /staff is now the app's home.
      { source: "/staff/invite", destination: `${BASE_PATH}/staff/invite`, basePath: false, permanent: false },
      { source: "/staff/import/:path*", destination: `${BASE_PATH}/staff/import/:path*`, basePath: false, permanent: false },
      {
        source: "/staff/:id([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/:path*",
        destination: `${BASE_PATH}/staff/:id/:path*`,
        basePath: false,
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      // GET /robots.txt on the staff host answers 200 with the staff
      // app's robots policy, instead of the old chain — a 307 hop to
      // /staff/robots.txt that ended in a 404 before Sprint 1, and a
      // redirect hop after it. Crawlers fetch /robots.txt first; the
      // policy must be the first thing they get. The policy itself lives
      // in src/app/robots.ts (served at /staff/robots.txt); basePath:
      // false keeps the source at the host root, not under /staff.
      // Removing this rewrite and the robots.txt exclusion in the
      // catch-all redirect above restores the previous behaviour exactly.
      { source: "/robots.txt", destination: "/staff/robots.txt", basePath: false },
    ];
  },
  // Preview builds send the browser's API calls through /api/preview-api (see
  // that route). Decided here, at build time, from Vercel's own VERCEL_ENV, so
  // no one has to remember to set it per environment.
  env: {
    NEXT_PUBLIC_API_VIA_PREVIEW_PROXY: process.env.VERCEL_ENV === "preview" ? "1" : "",
    NEXT_PUBLIC_BASE_PATH: BASE_PATH,
  },
  // Workspace packages are TS-source — let Next transpile them.
  //
  // Divergence note: apps/api consumes @school-kit/* from each package's
  // compiled dist/ (the "ESM module resolution" rule in CLAUDE.md — Node
  // ESM's strict resolution requires .js extensions and built artifacts).
  // The web app instead lets Next transpile straight from TS source via
  // transpilePackages. Trade-off accepted for Phase 0:
  //   + No "build packages first" step in the web dev loop; Next picks up
  //     edits in packages/* on hot-reload immediately.
  //   - Web and API now have different import-resolution semantics; a
  //     package that builds clean and the API can import is not proof
  //     it works for the web app, and vice versa.
  // Revisit once a package change breaks one consumer but not the other,
  // or once we start shipping the web build to staging — at that point
  // align both consumers on dist/ and remove this flag.
  transpilePackages: ["@school-kit/ui", "@school-kit/types"],
  // /help/guide (apps/web/src/app/help/guide/page.tsx) imports
  // docs/onboarding-guide.md directly so there's exactly one copy of the
  // guide, not a duplicate synced by hand. `asset/source` is webpack 5's
  // built-in "inline this file's contents as a string" module type (no
  // extra loader package) — the markdown gets baked into the compiled JS
  // bundle at build time as a plain string constant. Deliberately NOT a
  // runtime `fs.readFileSync` of a path outside apps/web: that would depend
  // on Vercel's file-tracing including a sibling monorepo directory in the
  // deployed serverless bundle, which is the kind of thing that works in
  // dev and silently 404s/ENOENTs in prod. This way there's no separate file
  // dependency to trace at all — see also src/types/markdown.d.ts for the
  // corresponding `*.md` module declaration.
  webpack(config) {
    config.module.rules.push({ test: /\.md$/, type: "asset/source" });
    return config;
  },
};

// Source maps to Sentry, so a production stack trace names our files and lines
// instead of minified chunks (docs/deferred.md, "Web builds upload no Sentry
// source maps"). Upload happens only when SENTRY_AUTH_TOKEN is present (set it
// on school-kit-web in Vercel, with SENTRY_ORG); without it the build is
// exactly as before. Maps are deleted after upload so the site never serves
// them. The SDK's build-time auto-instrumentation stays off: runtime
// behaviour is unchanged, instrumentation.ts already initialises Sentry.
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN || undefined;

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT_WEB || "school-kit-web",
  authToken: sentryAuthToken,
  silent: !process.env.CI,
  telemetry: false,
  widenClientFileUpload: true,
  sourcemaps: {
    disable: !sentryAuthToken,
    deleteSourcemapsAfterUpload: true,
  },
  autoInstrumentServerFunctions: false,
  autoInstrumentMiddleware: false,
  autoInstrumentAppDirectory: false,
});
