import { fileURLToPath } from "node:url";

import { defineConfig, devices } from "@playwright/test";
import dotenv from "dotenv";

// Load the repo-root .env into THIS process (and, because Playwright re-imports
// this config in every worker, into each worker too). Slice 11 cp4 needs
// `DATABASE_URL` available before any test imports `@school-kit/db`: the
// teacher-invitation fixture (e2e/fixtures/db.ts) seeds an Invitation row
// directly through the tenant client because no API endpoint creates a
// `roleKey='teacher'` invitation yet (POST /users/invite is admin-only in
// Phase 0). `basePrisma` is constructed at module import, so the env must be
// present first; doing it here at config module-scope guarantees that ordering.
dotenv.config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
});

const isolated = process.env.E2E_ISOLATED === "1";
// E2E_NEXT_START=1: serve the web, portal and exam apps from production
// builds (`next start`) instead of `next dev`. CI sets it and builds the three
// apps in a step before this one. Measured on #502's run (2026-11-08): under
// `next dev`, 275 on-demand page compiles took 12.1 of the suite's 46 minutes,
// and Fast Refresh rebuilt pages in the middle of tests that then hung until
// the 3- or 6-minute test timeout. A production server compiles nothing at
// request time and has no hot reloader. Locally, `next dev` stays the default.
const nextStart = process.env.E2E_NEXT_START === "1";
const webUrl = process.env.E2E_WEB_URL ?? "http://localhost:3001";
const SCHOOL_ADDRESS_DOMAIN = process.env.SCHOOL_ADDRESS_DOMAIN || "localhost:3002";
const apiUrl = (process.env.E2E_API_URL ?? "http://localhost:4000/api/v1/").replace(/\/?api\/v1\/?$/, "");

// Phase 0 smoke seeded this harness; slice 11 cp4 grows it into a small
// fixture-backed suite (see e2e/fixtures/). We're now past the "5+ tests"
// threshold the original comment deferred richer coverage behind, so fixtures
// live in e2e/fixtures/ and tests stay API-first for setup, UI-only for
// assertions.
export default defineConfig({
  testDir: "./tests",
  // Long-running by design: ~9 distinct routes compiled on-demand by Next.js
  // dev mode add up to a lot of cold-compile wall-clock per run. Production
  // builds compress this dramatically, but using dev mode in CI keeps the
  // setup symmetric with local. 180s is comfortable headroom over the
  // observed 60–90s end-to-end.
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI
    ? [["list"], ["github"], ["html", { open: "never" }]]
    : "list",
  use: {
    baseURL: webUrl,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  // Spawn both servers when they're not already running. Locally this lets
  // the dev defaulting `pnpm dev` setup keep its servers; CI gets fresh
  // boots. Healthcheck URL is the unauthenticated GET /api/v1/health
  // endpoint (apps/api/src/health/health.controller.ts) — Playwright polls
  // it until a 2xx, then runs the test.
  webServer: isolated
    ? []
    : [
        {
          command: "pnpm --filter @school-kit/api dev",
          url: `${apiUrl}/api/v1/health`,
          reuseExistingServer: !process.env.CI,
          timeout: 180_000,
          stdout: "pipe",
          stderr: "pipe",
          cwd: "..",
          // Schools' own addresses in development: "<code>.localhost:3002",
          // which browsers resolve to this machine (school-hosted-apps.spec.ts).
          env: { SCHOOL_ADDRESS_DOMAIN: SCHOOL_ADDRESS_DOMAIN },
        },
        {
          command: nextStart
            ? "pnpm --filter @school-kit/web exec next start --port 3001"
            : "pnpm --filter @school-kit/web dev",
          url: webUrl,
          reuseExistingServer: !process.env.CI,
          timeout: 180_000,
          stdout: "pipe",
          stderr: "pipe",
          cwd: "..",
          // A full run compiles every page; with the default heap the Next.js
          // dev server restarts mid-run ("approaching the used memory
          // threshold") and the test on screen stalls until the job times
          // out (#454, #456). More heap; GitHub's runners have 16 GB.
          env: {
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --max-old-space-size=6144`.trim(),
            NEXT_PUBLIC_SCHOOL_ADDRESS_DOMAIN: SCHOOL_ADDRESS_DOMAIN,
          },
        },
    // apps/portal (:3002), added 2026-08-27 for the guardian auth suite.
    // Until then this harness only ever booted api + web, so the guardian
    // portal had NO browser coverage at all — which is part of why a login
    // screen kept a dead "You're signed in / Continue" interstitial through
    // two slices without anyone tripping over it.
    //
    // baseURL stays http://localhost:3001 (the staff app, which every
    // pre-existing spec relies on). Portal specs use absolute URLs, so the
    // two apps cannot be confused for one another in a test.
    {
      command: nextStart
        ? "pnpm --filter @school-kit/portal exec next start --port 3002"
        : "pnpm --filter @school-kit/portal dev",
      url: "http://localhost:3002/login",
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
      cwd: "..",
      env: { NEXT_PUBLIC_SCHOOL_ADDRESS_DOMAIN: SCHOOL_ADDRESS_DOMAIN },
        },
    // apps/cbt (:3003), the lab computers' exam app (docs/modules/cbt.md
    // D9), added with CBT2. Its specs use absolute URLs, like the portal's.
    {
      command: nextStart
        ? "pnpm --filter @school-kit/cbt exec next start --port 3003"
        : "pnpm --filter @school-kit/cbt dev",
      url: "http://localhost:3003",
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
      cwd: "..",
        },
      ],
});
