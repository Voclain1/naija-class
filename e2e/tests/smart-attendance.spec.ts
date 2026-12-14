import { expect, test, type Page, type TestInfo } from "@playwright/test";

// Smart Attendance frontend (feat/smart-attendance-frontend, stacked on
// feat/smart-attendance-backend @8913cfb, contract 1.1:
// docs/modules/smart-attendance.md on the backend branch).
//
// WHY FULLY MOCKED (page.route), NOT REAL-STACK SEEDED:
// The house pattern is API-first seeding via e2e/fixtures/ (loginAsAdmin
// provisions a fresh school; see fixtures/session.ts), with page.route used
// to fake only the boundary under test (assistant-orchestration.spec.ts) —
// or, for the most recent frontend-only workstream, a fully mocked API with
// a fixture session cookie (checkout-v2-guardian.spec.ts,
// direct-bank-transfer-ui.spec.ts staff section). Smart Attendance has no
// seeding helpers in e2e/fixtures/, the backend lives on the stacked branch
// (not in this checkout), and scanning requires the platform flag
// SMART_ATTENDANCE_ENABLED + an enabled school policy + a station assignment
// — none of which a fixture can arrange today. So this spec follows the
// direct-bank-transfer-ui staff precedent exactly: fixture `sk_session`
// cookie, one `**/api/v1/**` route answering /auth/me, /schools/me and
// /smart-attendance/* with fictional records, everything else 404.
// When Codex lands smart-attendance seeding helpers, the gate happy path
// should be re-pointed at the real stack and these mocks kept for the
// error/duplicate/expiry states that are hard to seed deterministically.
//
// No real school, student, staff member or credential is touched. The
// "credentials" below are invented strings; the server never stores
// credentials and neither does this spec beyond the mocked request bodies
// it asserts on.
//
// UI CONTRACT (routes verified against the staged workspace tabs in
// components/smart-attendance/workspace.tsx; gate copy is assumed —
// integrator: align copy or update these regexes, they are deliberately
// tolerant, but the routes and accessible names are load-bearing):
//   Routes: /gate (operator workspace, outside the admin shell);
//     /smart-attendance (overview), /smart-attendance/students,
//     /smart-attendance/staff, /smart-attendance/events,
//     /smart-attendance/exceptions, /smart-attendance/stations,
//     /smart-attendance/policy, /smart-attendance/reports.
//   Gate: station picker labelled /station/i; direction toggle buttons
//     "IN"/"OUT" (aria-pressed or radio); manual entry labelled
//     /card|credential|code/i with a /look up|check|find/i submit;
//     identity confirmation showing the lookup displayName with
//     /confirm|record/i and /cancel|not (them|this person)/i actions;
//     outcome announced in an aria-live region; camera start button
//     /camera/i; session-expiry state with /sign in again|try again/i.
//   Admin pages: an <h1> naming the page; loading via role="status" or
//     aria-busy; empty state text; error state with a /retry|try again/i
//     button (house InlineAlert pattern).
//
// Screenshots: test-results/smart-attendance/{desktop,tablet,mobile}-*.png
// (also attached to the report), mirroring checkout-v2-guardian's shot().

const web = process.env.E2E_WEB_URL ?? "http://localhost:3001";
const school = "Fixture Academy (fictional)";
const stationId = "30000000-0000-4000-8000-000000000001";
const operatorId = "30000000-0000-4000-8000-000000000002";
const studentId = "30000000-0000-4000-8000-000000000003";
const staffId = "30000000-0000-4000-8000-000000000004";

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "mobile", width: 360, height: 800 },
] as const;

async function shot(page: Page, info: TestInfo, name: string) {
  const body = await page.screenshot({
    path: `test-results/smart-attendance/${name}.png`,
    fullPage: true,
  });
  await info.attach(name, { body, contentType: "image/png" });
}

const policy = {
  enabled: true,
  weekdays: [1, 2, 3, 4, 5],
  studentArrival: 450, // 07:30 Africa/Lagos, minutes after midnight
  staffArrival: 420,
  graceMinutes: 10,
  version: 3,
  platformEnabled: true,
  timezone: "Africa/Lagos",
  offlineEnabled: false,
};

const station = {
  id: stationId,
  name: "Main gate (fictional)",
  operatorId,
  direction: "BOTH",
  enabled: true,
};

function dayRow(holderKind: "STUDENT" | "STAFF", holderId: string, displayName: string) {
  return {
    holderKind,
    holderId,
    displayName, // harmless if contract 1.1 still omits it; see journal gap
    schoolDay: "2026-12-13",
    firstIn: "2026-12-13T06:42:00.000Z",
    lastOut: null,
    openSince: "2026-12-13T06:42:00.000Z",
    completedMinutes: 0,
    lateMinutes: 0,
    missingCheckout: false,
    reviewRequired: holderKind === "STAFF",
    policyVersion: 3,
  };
}

function eventRow(outcome: string, action: "IN" | "OUT" = "IN") {
  return {
    id: `30000000-0000-4000-8000-0000000000${outcome === "RECORDED" ? "11" : outcome === "ALREADY_IN" ? "12" : "13"}`,
    holderKind: "STUDENT",
    holderId: studentId,
    displayName: "Ada Fixture",
    actorId: operatorId,
    stationId,
    referenceId: null,
    action,
    outcome,
    reason: null,
    schoolDay: "2026-12-13",
    capturedAt: "2026-12-13T06:42:00.000Z",
    receivedAt: "2026-12-13T06:42:01.000Z",
    policyVersion: 3,
  };
}

type MockOptions = {
  /** Stations assigned to the operator; [] = unassigned empty state. */
  stations?: unknown[];
  /** Lookup result per credential; default: Ada Fixture (STUDENT). */
  lookup?: Record<string, { status: number; json: unknown }>;
  /** Scan outcome queue; last entry repeats. Default RECORDED. */
  scanOutcomes?: string[];
  /** First scan answers 401 INVALID_SESSION, then scans succeed. */
  expireFirstScan?: boolean;
  /** Artificial latency (ms) on smart-attendance GETs, for loading states. */
  delayMs?: number;
  /** Path suffixes under /smart-attendance that answer 500. */
  failPaths?: string[];
  /** Empty lists/days/events everywhere. */
  empty?: boolean;
};

type Calls = {
  lookups: Record<string, unknown>[];
  scans: Record<string, unknown>[];
};

async function mockApi(page: Page, opts: MockOptions = {}): Promise<Calls> {
  await page.context().addCookies([{ name: "sk_session", value: "fixture-only", url: web }]);
  const calls: Calls = { lookups: [], scans: [] };
  const outcomes = [...(opts.scanOutcomes ?? ["RECORDED"])];
  let expired = opts.expireFirstScan ?? false;
  const permissions = ["presence.read", "presence.review", "presence.export", "attendance.read"];

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (path === "/api/v1/auth/me") {
      return route.fulfill({
        json: {
          user: {
            id: operatorId,
            firstName: "Fixture",
            lastName: "Operator",
            email: "fixture-operator@example.test",
            tourCompletedAt: "2026-11-30T10:00:00Z",
          },
          school: { id: stationId, name: school, status: "ACTIVE", onboardingStep: 5 },
          roles: [{ key: "owner", name: "Owner", permissions }],
          permissions,
        },
      });
    }
    if (path === "/api/v1/schools/me") {
      return route.fulfill({ json: { id: stationId, name: school, status: "ACTIVE" } });
    }
    if (!path.startsWith("/api/v1/smart-attendance")) {
      return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
    }

    const sub = path.replace("/api/v1/smart-attendance", "");
    if (opts.delayMs && method === "GET") {
      await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
    }
    if (opts.failPaths?.some((suffix) => sub.startsWith(suffix))) {
      return route.fulfill({
        status: 500,
        json: { error: { code: "INTERNAL", message: "Fixture failure" } },
      });
    }

    if (sub === "/policy" && method === "GET") return route.fulfill({ json: policy });
    if (sub === "/policy" && method === "PUT") {
      const body = request.postDataJSON() as Record<string, unknown>;
      return route.fulfill({ json: { ...policy, ...body, version: policy.version + 1 } });
    }
    if (sub === "/stations" && method === "GET") {
      const data = opts.empty ? [] : (opts.stations ?? [station]);
      return route.fulfill({ json: { data, hasMore: false } });
    }
    if (sub === "/stations" && method === "PUT") {
      return route.fulfill({ json: { ...station, ...(request.postDataJSON() as object) } });
    }
    if (sub === "/lookup" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      calls.lookups.push(body);
      const canned = opts.lookup?.[String(body.credential)];
      if (canned) return route.fulfill({ status: canned.status, json: canned.json as never });
      if (String(body.credential).includes("staff")) {
        return route.fulfill({ json: { holderKind: "STAFF", displayName: "Bola Fixture" } });
      }
      return route.fulfill({ json: { holderKind: "STUDENT", displayName: "Ada Fixture" } });
    }
    if (sub === "/scans" && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      calls.scans.push(body);
      if (expired) {
        expired = false;
        return route.fulfill({
          status: 401,
          json: { error: { code: "INVALID_SESSION", message: "Session expired" } },
        });
      }
      const outcome = outcomes.length > 1 ? outcomes.shift()! : outcomes[0]!;
      return route.fulfill({
        json: {
          event: eventRow(outcome, body.direction === "OUT" ? "OUT" : "IN"),
          replayed: false,
        },
      });
    }
    if (sub === "/days" && method === "GET") {
      const data = opts.empty
        ? []
        : [dayRow("STUDENT", studentId, "Ada Fixture"), dayRow("STAFF", staffId, "Bola Fixture")];
      return route.fulfill({ json: { data, hasMore: false } });
    }
    if (sub === "/events" && method === "GET") {
      const outcome = new URL(request.url()).searchParams.get("outcome");
      const data = opts.empty
        ? []
        : outcome
          ? [eventRow(outcome, outcome === "NO_OPEN_VISIT" ? "OUT" : "IN")]
          : [eventRow("RECORDED"), eventRow("ALREADY_IN"), eventRow("NO_OPEN_VISIT", "OUT")];
      return route.fulfill({ json: { data, hasMore: false } });
    }
    if (sub === "/exports/events" && method === "POST") {
      return route.fulfill({ json: { data: opts.empty ? [] : [eventRow("RECORDED")], hasMore: false } });
    }
    if (/^\/events\/[^/]+\/corrections$/.test(sub) && method === "POST") {
      return route.fulfill({ json: { event: eventRow("RECORDED"), replayed: false } });
    }
    // Contract 1.1 extensions (lib/smart-attendance/smart-attendance-api.ts).
    if (sub === "/extensions/features") {
      const features = {
        offline: false,
        mobile: false,
        schedules: false,
        notifications: false,
        platform: { offline: false, mobile: false, schedules: false, notifications: false },
      };
      return route.fulfill({ json: features });
    }
    if (sub === "/extensions/devices" && method === "GET") {
      return route.fulfill({ json: opts.empty ? [] : [{
        id: "30000000-0000-4000-8000-000000000021", stationId, operatorId,
        label: "Gate phone (fictional)", revokedAt: null, createdAt: "2026-12-13T06:00:00.000Z",
      }] });
    }
    if (sub === "/extensions/offline/reviews" && method === "GET") {
      return route.fulfill({ json: [] });
    }
    if (sub === "/extensions/schedules" && method === "GET") {
      return route.fulfill({ json: [] });
    }
    if (sub.startsWith("/extensions/reports/") && method === "POST") {
      const data = opts.empty ? [] : [{ ...dayRow("STUDENT", studentId, "Ada Fixture"), earlyDepartureMinutes: null }];
      return route.fulfill({
        json: {
          data,
          trends: [{ schoolDay: "2026-12-13", present: data.length, late: 0, missingCheckout: 0 }],
          hasMore: false,
          pageTotals: { completedMinutes: 0, lateVisits: 0, missingCheckouts: 0 },
        },
      });
    }
    if (method === "GET") return route.fulfill({ json: { data: [], hasMore: false } });
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  return calls;
}

/** Manual-entry path: type a fictional credential, look up, confirm identity. */
async function manualScan(page: Page, credential: string) {
  const input = page.getByLabel(/card|credential|code/i).first();
  await input.fill(credential);
  await page.getByRole("button", { name: /look up|check|find/i }).first().click();
}

async function confirmIdentity(page: Page, displayName: string) {
  // Scope to the confirm panel: the name also appears in the sr-only live
  // region and, after a scan, in feedback/recent-scans — an unscoped
  // getByText is a strict-mode violation.
  await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText(displayName, { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /confirm|record/i }).first().click();
}

async function expectNoHorizontalOverflow(page: Page, label: string) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, `horizontal overflow at ${label}`).toBeLessThanOrEqual(clientWidth + 1);
}

// ---------------------------------------------------------------- gate ---

test("gate: operator with no station assignment sees the empty state and cannot scan", async ({ page }) => {
  const calls = await mockApi(page, { stations: [] });
  await page.goto("/gate");
  await expect(
    page.getByText(/no station|not assigned|ask (an|your) admin|no gate/i).first(),
  ).toBeVisible();
  // Manual entry, if rendered at all, must not reach lookup/scan unassigned.
  const input = page.getByLabel(/card|credential|code/i).first();
  if ((await input.count()) > 0 && (await input.isEnabled())) {
    await input.fill("fixture-card-001");
    const submit = page.getByRole("button", { name: /look up|check|find/i }).first();
    if ((await submit.count()) > 0 && (await submit.isEnabled())) await submit.click();
  }
  await page.waitForTimeout(500);
  expect(calls.lookups).toHaveLength(0);
  expect(calls.scans).toHaveLength(0);
});

test("gate: IN/OUT toggle is explicit, labelled and sent as chosen (never auto-toggles)", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/gate");
  const inToggle = page.getByRole("button", { name: /^in$/i }).or(page.getByRole("radio", { name: /^in$/i })).first();
  const outToggle = page.getByRole("button", { name: /^out$/i }).or(page.getByRole("radio", { name: /^out$/i })).first();
  await expect(inToggle).toBeVisible();
  await expect(outToggle).toBeVisible();

  await outToggle.click();
  await expect(outToggle).toHaveAttribute("aria-pressed", "true").catch(async () => {
    await expect(outToggle).toBeChecked();
  });
  await manualScan(page, "fixture-card-001");
  await confirmIdentity(page, "Ada Fixture");
  await expect(page.getByText(/recorded|checked out|goodbye/i).first()).toBeVisible();
  expect(calls.scans).toHaveLength(1);
  expect(calls.scans[0]).toMatchObject({ stationId, direction: "OUT", identityConfirmed: true });
  // Direction stays OUT after the scan — the operator, not the app, decides.
  await expect(outToggle).toHaveAttribute("aria-pressed", "true").catch(async () => {
    await expect(outToggle).toBeChecked();
  });
});

test("gate: manual lookup shows identity for confirmation before recording success", async ({ page }, info) => {
  const calls = await mockApi(page);
  await page.goto("/gate");
  await manualScan(page, "fixture-card-001");
  // Identity confirmation gate: name shown, nothing recorded yet.
  await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText("Ada Fixture", { exact: true }),
  ).toBeVisible();
  expect(calls.lookups[0]).toMatchObject({ stationId, credential: "fixture-card-001" });
  expect(calls.scans).toHaveLength(0);
  await shot(page, info, "desktop-confirmation");

  await page.getByRole("button", { name: /confirm|record/i }).first().click();
  const live = page.locator('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"]').first();
  await expect(live).toContainText(/recorded|checked in|welcome/i);
  expect(calls.scans).toHaveLength(1);
  expect(calls.scans[0]).toMatchObject({ direction: "IN", identityConfirmed: true });
  expect(String(calls.scans[0]!.id)).toMatch(/^[0-9a-f-]{36}$/i);
  await shot(page, info, "desktop-success");
});

test("gate: cancelling identity confirmation records nothing", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/gate");
  await manualScan(page, "fixture-card-001");
  await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText("Ada Fixture", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: /cancel|not (them|this person)|wrong/i }).first().click();
  await page.waitForTimeout(500);
  expect(calls.scans).toHaveLength(0);
});

test("gate: ALREADY_IN duplicate is a distinct state, not a success", async ({ page }, info) => {
  await mockApi(page, { scanOutcomes: ["ALREADY_IN"] });
  await page.goto("/gate");
  await manualScan(page, "fixture-card-001");
  await confirmIdentity(page, "Ada Fixture");
  await expect(page.getByText(/already (in|checked in|recorded)/i).first()).toBeVisible();
  await shot(page, info, "desktop-error");
});

test("gate: OUT with no open visit shows NO_OPEN_VISIT state", async ({ page }) => {
  const calls = await mockApi(page, { scanOutcomes: ["NO_OPEN_VISIT"] });
  await page.goto("/gate");
  await page.getByRole("button", { name: /^out$/i }).or(page.getByRole("radio", { name: /^out$/i })).first().click();
  await manualScan(page, "fixture-card-001");
  await confirmIdentity(page, "Ada Fixture");
  await expect(page.getByText(/no open visit|not checked in|no record of (entry|arrival)/i).first()).toBeVisible();
  expect(calls.scans[0]).toMatchObject({ direction: "OUT" });
});

test("gate: invalid card shows the card error and never calls scans", async ({ page }) => {
  const calls = await mockApi(page, {
    lookup: {
      "fixture-card-bad": {
        status: 404,
        json: { error: { code: "PRESENCE_CARD_INVALID", message: "Card not recognised" } },
      },
    },
  });
  await page.goto("/gate");
  await manualScan(page, "fixture-card-bad");
  await expect(page.getByText(/not recognised|not recognized|invalid|unknown card/i).first()).toBeVisible();
  expect(calls.scans).toHaveLength(0);
});

test("gate: camera permission denial falls back to manual entry", async ({ page }) => {
  await page.addInitScript(() => {
    // Deny the camera and hide BarcodeDetector: the worst-case browser.
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: () =>
          Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })),
      },
    });
    // @ts-expect-error fixture: simulate a browser without BarcodeDetector
    delete window.BarcodeDetector;
  });
  const calls = await mockApi(page);
  await page.goto("/gate");
  const cameraButton = page.getByRole("button", { name: /camera|scan/i }).first();
  if ((await cameraButton.count()) > 0 && (await cameraButton.isVisible())) {
    await cameraButton.click();
  }
  await expect(
    page.getByText(/camera.*(blocked|denied|unavailable|not allowed)|allow camera|type the code|enter.*manually/i).first(),
  ).toBeVisible();
  // Manual path still completes end to end.
  await manualScan(page, "fixture-card-001");
  await confirmIdentity(page, "Ada Fixture");
  await expect(page.getByText(/recorded|checked in|welcome/i).first()).toBeVisible();
  expect(calls.scans).toHaveLength(1);
});

test("gate: rapid consecutive scans each get a fresh UUID; double-confirm sends once", async ({ page }) => {
  const calls = await mockApi(page);
  await page.goto("/gate");
  for (const credential of ["fixture-card-001", "fixture-card-002", "fixture-staff-001"]) {
    await manualScan(page, credential);
    await confirmIdentity(page, credential.includes("staff") ? "Bola Fixture" : "Ada Fixture");
    await expect(page.getByText(/recorded|checked in|welcome/i).first()).toBeVisible();
  }
  await expect.poll(() => calls.scans.length).toBe(3);
  const ids = calls.scans.map((scan) => String(scan.id));
  expect(new Set(ids).size, "each new action is a new UUID").toBe(3);

  // Double-clicking confirm must not double-record (same action, one UUID).
  await manualScan(page, "fixture-card-003");
  await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText("Ada Fixture", { exact: true }),
  ).toBeVisible();
  const confirm = page.getByRole("button", { name: /confirm|record/i }).first();
  await confirm.dblclick();
  await expect(page.getByText(/recorded|checked in|welcome/i).first()).toBeVisible();
  await page.waitForTimeout(500);
  await expect.poll(() => calls.scans.length).toBe(4);
});

test("gate: session expiry mid-scan is surfaced and recovery completes the scan", async ({ page }) => {
  const calls = await mockApi(page, { expireFirstScan: true });
  await page.goto("/gate");
  await manualScan(page, "fixture-card-001");
  await confirmIdentity(page, "Ada Fixture");
  await expect(page.getByText(/session (has )?expired|sign in again/i).first()).toBeVisible();
  // Recovery affordance: sign-in link (preserving return) or an in-place retry.
  const recovery = page
    .getByRole("link", { name: /sign in/i })
    .or(page.getByRole("button", { name: /sign in again|try again|retry/i }))
    .first();
  await expect(recovery).toBeVisible();
  const href = await recovery.getAttribute("href").catch(() => null);
  if (href) {
    expect(href).toContain("/login");
  } else {
    await recovery.click();
    // After re-auth the operator can finish without re-scanning from scratch
    // or, at minimum, by confirming again; either way one success lands.
    const confirm = page.getByRole("button", { name: /confirm|record/i }).first();
    if ((await confirm.count()) > 0 && (await confirm.isVisible())) await confirm.click();
    await expect(page.getByText(/recorded|checked in|welcome/i).first()).toBeVisible();
    expect(calls.scans.length).toBeGreaterThanOrEqual(2);
  }
});

// --------------------------------------------------------------- admin ---

const ADMIN_PAGES = [
  { path: "/smart-attendance", heading: /smart attendance|overview|presence/i },
  { path: "/smart-attendance/students", heading: /students/i },
  { path: "/smart-attendance/staff", heading: /staff/i },
  { path: "/smart-attendance/events", heading: /events|history/i },
  { path: "/smart-attendance/exceptions", heading: /exceptions|review/i },
  { path: "/smart-attendance/stations", heading: /stations|gates/i },
  { path: "/smart-attendance/policy", heading: /policy|settings/i },
  { path: "/smart-attendance/reports", heading: /reports|exports/i },
] as const;

for (const adminPage of ADMIN_PAGES) {
  test(`admin ${adminPage.path} renders populated`, async ({ page }) => {
    await mockApi(page);
    await page.goto(adminPage.path);
    await expect(page.getByRole("heading", { name: adminPage.heading }).first()).toBeVisible();
  });

  test(`admin ${adminPage.path} renders its empty state`, async ({ page }) => {
    await mockApi(page, { empty: true });
    await page.goto(adminPage.path);
    await expect(page.getByRole("heading", { name: adminPage.heading }).first()).toBeVisible();
    await expect(
      page.getByText(/nothing|nobody|no (records|events|students|staff|stations|exceptions|data|scans|report|rows|match)|clear|empty|not (yet|set up)|offline/i).first(),
    ).toBeVisible();
  });

  test(`admin ${adminPage.path} renders its error state with retry`, async ({ page }) => {
    await mockApi(page, { failPaths: ["/policy", "/stations", "/days", "/events", "/extensions"] });
    await page.goto(adminPage.path);
    if (adminPage.path.endsWith("/reports")) {
      // Reports query on demand, not on load: run one to surface the error.
      await page.getByRole("button", { name: /run report|generate|query/i }).first().click();
    }
    await expect(page.getByText(/could not|couldn't|failed|something went wrong|try again/i).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /retry|try again/i }).first()).toBeVisible();
  });
}

test("admin overview shows a loading state before data lands", async ({ page }) => {
  await mockApi(page, { delayMs: 5000 });
  await page.goto("/smart-attendance");
  await expect(
    page.locator('[aria-busy="true"], [role="status"]').or(page.getByText(/loading/i)).first(),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: /smart attendance|overview|presence/i }).first()).toBeVisible();
});

test("admin policy page is honest that web offline scanning is unavailable", async ({ page }) => {
  await mockApi(page);
  await page.goto("/smart-attendance/policy");
  await expect(page.getByText(/offline/i).first()).toBeVisible();
  await expect(page.getByText(/not available|unavailable|online only|requires (a )?connection/i).first()).toBeVisible();
});

// -------------------------------------------------- viewports / a11y -----

for (const viewport of VIEWPORTS) {
  test(`screenshots + no horizontal overflow at ${viewport.name} (${viewport.width}px)`, async ({ page }, info) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await mockApi(page, { scanOutcomes: ["RECORDED", "ALREADY_IN"] });

    await page.goto("/smart-attendance");
    await expect(page.getByRole("heading", { name: /smart attendance|overview|presence/i }).first()).toBeVisible();
    await expectNoHorizontalOverflow(page, `${viewport.name} overview`);
    await shot(page, info, `${viewport.name}-overview`);

    await page.goto("/gate");
    await expect(page.getByLabel(/card|credential|code/i).first()).toBeVisible();
    await expectNoHorizontalOverflow(page, `${viewport.name} gate`);
    await shot(page, info, `${viewport.name}-gate-scanner`);

    await manualScan(page, "fixture-card-001");
    await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText("Ada Fixture", { exact: true }),
  ).toBeVisible();
    await expectNoHorizontalOverflow(page, `${viewport.name} confirmation`);
    await shot(page, info, `${viewport.name}-confirmation`);

    await page.getByRole("button", { name: /confirm|record/i }).first().click();
    await expect(page.getByText(/recorded|checked in|welcome/i).first()).toBeVisible();
    await shot(page, info, `${viewport.name}-success`);

    await manualScan(page, "fixture-card-001");
    await confirmIdentity(page, "Ada Fixture");
    await expect(page.getByText(/already (in|checked in|recorded)/i).first()).toBeVisible();
    await expectNoHorizontalOverflow(page, `${viewport.name} error`);
    await shot(page, info, `${viewport.name}-error`);

    await page.goto("/smart-attendance/exceptions");
    await expect(page.getByRole("heading", { name: /exceptions|review/i }).first()).toBeVisible();
    await expectNoHorizontalOverflow(page, `${viewport.name} exceptions`);
    await shot(page, info, `${viewport.name}-exceptions`);
  });
}

test("accessibility: labels, aria-live outcome, keyboard path and focus return", async ({ page }) => {
  await mockApi(page);
  await page.goto("/gate");

  // Every interactive control on the gate has an accessible name.
  const unnamed = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>("button, input, select, a[href]"))
      .filter((el) => el.offsetParent !== null)
      .filter((el) => !(el.getAttribute("aria-label") || el.textContent?.trim() || (el as HTMLInputElement).labels?.length))
      .map((el) => el.tagName),
  );
  expect(unnamed, "controls without accessible names").toEqual([]);

  // Keyboard-only: focus manual entry, type, Enter to look up.
  const input = page.getByLabel(/card|credential|code/i).first();
  await input.focus();
  await expect(input).toBeFocused();
  await page.keyboard.type("fixture-card-001");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("region", { name: "Confirm identity" }).getByText("Ada Fixture", { exact: true }),
  ).toBeVisible();

  await page.getByRole("button", { name: /confirm|record/i }).first().click();
  const live = page.locator('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"]').first();
  await expect(live).toContainText(/recorded|checked in|welcome/i);

  // Focus returns to the credential entry (or the outcome) for the next
  // person in the queue — never lost to <body>.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName ?? ""))
    .not.toBe("BODY");
});
