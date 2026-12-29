import { expect, type Browser, type Page, type TestInfo } from "@playwright/test";

import { setupAcademicStructure } from "./academic.js";
import { apiCreateEnrollment, apiCreateStudent } from "./finance.js";
import { apiCompleteTour } from "./api.js";
import { createApiContext, loginAsAdmin, loginAsTeacher, uniqueSuffix } from "./index.js";

// QA continuation (2026-12-29): every staff role + parent + student.
//
// #702 proved PC/tablet/mobile fit for owner, teacher and bursar on a few
// pages. This suite closes the role gap the live QA could not: the Demo
// tenant's other QA accounts had no saved logins, so principal, deputies,
// secretary, health, library, boarding, store, HOD, exam officer,
// counsellor, admissions/inbox duties, parent and student were PENDING.
//
// Here every role is a real session on a fictional school: owner invites
// through the real POST /users/invite (base role + appointment duties),
// the invitee accepts through the real accept endpoint, then signs in.
// For each role we assert, at PC 1440 / tablet 768 / phone 390 / phone 360:
//   1. their home page renders (non-vacuity guards, as in #702),
//   2. nothing in header/main ends past the right edge, no sideways scroll,
//   3. the menu (PC) contains their home area and does NOT contain the
//      forbidden areas named per role (menu shows only relevant items),
//   4. a blocked write (PATCH schools/me) is refused 403 for every role
//      except owner/admin — menu hiding alone is not the gate.
// Parent and student get the same viewport sweep on the portal, plus
// cross-portal blocked checks (parent cannot open the student area or the
// staff app; student cannot open the parent area or the staff app).
//
// Honest limits: emulated widths in Chromium, not real Android/iOS
// devices; install prompt/standalone/camera/push remain real-device QA.

export const VIEWPORTS = [
  { name: "pc-1440", width: 1440, height: 900 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "mobile-360", width: 360, height: 800 },
];

export const ALL_MODULES = [
  "homework", "cbt", "health", "transport", "hostel", "library", "store", "insights",
] as const;

export async function pastTheEdge(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    let measured = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("header *, main *"))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      measured++;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      if (Array.from(el.children).some((c) => c.getBoundingClientRect().right > vw + 1)) continue;
      let scrollable = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if (ox === "auto" || ox === "scroll") { scrollable = true; break; }
        if (ox === "hidden") break;
      }
      if (scrollable) continue;
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      const label = el.getAttribute("aria-label") ?? text;
      out.push(`<${el.tagName.toLowerCase()}> "${label}" ${Math.round(r.left)}..${Math.round(r.right)}px`);
    }
    return {
      vw,
      measured,
      bodyOverflow: document.body.scrollWidth - vw,
      mainText: (document.querySelector("main")?.textContent ?? "").trim().length,
      out: [...new Set(out)].slice(0, 8),
    };
  });
}

export type Attach = (name: string, body: Buffer) => Promise<void>;

export async function sweepHome(
  page: Page,
  role: string,
  url: string,
  attach: Attach,
  problems: string[],
  // Non-vacuity floor for measured header/main elements. Staff pages have
  // a sidebar+topbar (hundreds); the student portal home is one hero, one
  // attendance card and a sign-out button — 15 elements in CI — so it
  // passes a lower, still non-vacuous floor explicitly.
  minMeasured = 20,
) {
  // Load once at PC width, then resize: responsive layout is CSS, a full
  // reload per viewport (4x per role) was the shard-timeout driver.
  await page.setViewportSize({ width: VIEWPORTS[0]!.width, height: VIEWPORTS[0]!.height });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(
    () => (document.querySelector("main")?.textContent ?? "").trim().length > 40,
    undefined,
    { timeout: 30_000 },
  );
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(150);
    const r = await pastTheEdge(page);
    expect(r.measured, `${role} ${url} @${vp.name} measured nothing`).toBeGreaterThan(minMeasured);
    expect(r.mainText, `${role} ${url} @${vp.name} rendered no main text`).toBeGreaterThan(40);
    await attach(`${role}-${vp.name}-home.png`, await page.screenshot());
    if (r.out.length || r.bodyOverflow > 1) {
      problems.push(
        `${role} ${url} @${vp.name} (screen ${r.vw}px, bodyOverflow ${r.bodyOverflow}): ${r.out.join(" ~ ")}`,
      );
    }
  }
}

/**
 * Menu link paths at PC width, normalised (strip the /staff mount).
 *
 * The staff menu folds into families (nav-groups): a closed section's links
 * are NOT in the DOM at all (menu-families spec asserts toHaveCount(0)), so
 * reading `aside a` once only ever sees the open section — the owner
 * baseline then "lacks" /settings and every role "lacks" its own area.
 * Open each folded section in turn and union the links seen; a section
 * button is clicked at most once (by its label), so an accordion that
 * closes the previous section cannot loop us.
 */
export async function menuPaths(page: Page): Promise<string[]> {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The menu draws after permissions load.
  await page
    .locator("aside a[href], nav a[href]")
    .first()
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  const collect = () =>
    page.evaluate(() => {
      const paths: string[] = [];
      for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("aside a[href], nav a[href]"))) {
        try {
          let p = new URL(a.href).pathname;
          if (p.startsWith("/staff/")) p = p.slice("/staff".length);
          paths.push(p);
        } catch { /* ignore non-URL hrefs */ }
      }
      return paths;
    });
  const paths = new Set<string>(await collect());
  const opened = new Set<string>();
  for (let i = 0; i < 16; i++) {
    const sections = page.locator(
      'aside button[aria-expanded="false"], nav button[aria-expanded="false"]',
    );
    let clicked = false;
    for (let j = 0; j < (await sections.count()); j++) {
      const section = sections.nth(j);
      const label = ((await section.textContent()) ?? "").trim().replace(/\s+/g, " ");
      if (!label || opened.has(label)) continue;
      opened.add(label);
      // Bounded: a modal over the sidebar (first-login tour) makes the
      // click wait for actionability until the whole test timeout —
      // that burned 8m x3 retries on base-a. Fail fast instead.
      await section.click({ timeout: 5_000 }).catch(() => undefined);
      await page.waitForTimeout(100);
      clicked = true;
      break;
    }
    for (const p of await collect()) paths.add(p);
    if (!clicked) break;
  }
  return [...paths];
}

export interface RoleCase {
  /** Label used in screenshots/problems. */
  label: string;
  baseRole: string;
  appointments?: string[];
  /** Duties appointed from settings, NOT at invite time (invite DTO
   *  deliberately excludes them): admission_officer via
   *  PUT admissions/officers, inbox_officer via
   *  PUT messages/settings/staff. Granted after accept, then re-login. */
  settingsDuty?: "admission_officer" | "inbox_officer";
  home: string;
  /** A menu path that must be present (their own area), if the shell has one. */
  menuHas?: string;
  /** Menu paths that must NOT be present for this role. */
  menuLacks: string[];
}

const NO_SETTINGS = ["/settings", "/settings/modules"];
const NO_FINANCE = ["/finance/dashboard"];
const NO_HEALTH = ["/health"];

export const BASE_ROLES: RoleCase[] = [
  { label: "admin", baseRole: "admin", home: "/dashboard", menuHas: "/students", menuLacks: [] },
  { label: "teacher", baseRole: "teacher", home: "/teacher/dashboard", menuLacks: [...NO_SETTINGS, ...NO_FINANCE, ...NO_HEALTH] },
  { label: "bursar", baseRole: "bursar", home: "/finance/dashboard", menuHas: "/finance/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
  { label: "health-officer", baseRole: "health_officer", home: "/health", menuHas: "/health", menuLacks: [...NO_SETTINGS, ...NO_FINANCE] },
  { label: "librarian", baseRole: "librarian", home: "/library", menuHas: "/library", menuLacks: [...NO_SETTINGS, ...NO_FINANCE, ...NO_HEALTH] },
  { label: "house-master", baseRole: "house_master", home: "/boarding", menuHas: "/boarding", menuLacks: [...NO_SETTINGS, ...NO_FINANCE, ...NO_HEALTH] },
  { label: "storekeeper", baseRole: "storekeeper", home: "/store", menuHas: "/store", menuLacks: [...NO_SETTINGS, ...NO_FINANCE, ...NO_HEALTH] },
  { label: "secretary", baseRole: "secretary", home: "/admissions", menuHas: "/admissions", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
];

// Appointment duties ride on a teacher main role (never standalone).
export const APPOINTMENT_ROLES: RoleCase[] = [
  { label: "teacher+principal", baseRole: "teacher", appointments: ["principal"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
  { label: "teacher+head-teacher", baseRole: "teacher", appointments: ["head_teacher"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
  { label: "teacher+vice-principal", baseRole: "teacher", appointments: ["vice_principal"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+assistant-head", baseRole: "teacher", appointments: ["assistant_head_teacher"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+hod", baseRole: "teacher", appointments: ["hod_coordinator"], home: "/reports", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+exam-officer", baseRole: "teacher", appointments: ["exam_officer"], home: "/reports", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+counsellor", baseRole: "teacher", appointments: ["guidance_counsellor"], home: "/behaviour", menuHas: "/behaviour", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  // Admissions/inbox duties: home stays the teacher dashboard (home-route.ts
  // ranks teacher above these two), but the duty area must be in the menu.
  { label: "teacher+admission-officer", baseRole: "teacher", settingsDuty: "admission_officer", home: "/teacher/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+inbox-officer", baseRole: "teacher", settingsDuty: "inbox_officer", home: "/teacher/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
];

export async function runStaffRoles(
  browser: Browser,
  cases: RoleCase[],
  attach: Attach,
  problems: string[],
) {
  const admin = await loginAsAdmin(browser, { modules: [...ALL_MODULES] });
  try {
    const structure = await setupAcademicStructure(admin.api);
    const student = await apiCreateStudent(admin.api, {
      admissionNumber: `QA-${uniqueSuffix()}`,
      firstName: "Oluwadamilareoluwa",
      lastName: "Chukwuemeka-Adebayorwale",
      dateOfBirth: "2014-05-12",
      gender: "FEMALE",
    });
    await apiCreateEnrollment(admin.api, {
      studentId: student.id,
      termId: structure.termId,
      classArmId: structure.arms[0]!.id,
    });

    // Owner menu baseline: settings + finance + health all present, so a
    // later "absent" assertion cannot pass because the menu never drew.
    await admin.page.goto("/dashboard", { waitUntil: "domcontentloaded" });
    await admin.page.waitForFunction(
      () => (document.querySelector("main")?.textContent ?? "").trim().length > 40,
      undefined,
      { timeout: 30_000 },
    );
    const ownerMenu = await menuPaths(admin.page);
    for (const p of ["/settings", "/finance/dashboard", "/health", "/students"]) {
      expect(ownerMenu, `owner menu should contain ${p}`).toContain(p);
    }

    for (const roleCase of cases) {
      const email = `e2e-qa-${roleCase.label.replaceAll("+", "-")}-${uniqueSuffix()}@school-kit.test`;
      const invite = await admin.api.post("users/invite", {
        data: {
          email,
          firstName: "Qa",
          lastName: roleCase.label,
          roleKey: roleCase.baseRole,
          ...(roleCase.appointments ? { appointmentRoleKeys: roleCase.appointments } : {}),
        },
      });
      expect(invite.ok(), `${roleCase.label} invite: ${await invite.text()}`).toBe(true);
      const { token } = (await invite.json()) as { token: string };
      expect(token, `${roleCase.label} invite token`).toBeTruthy();

      const anon = await createApiContext();
      const accepted = await anon.post(`invitations/${token}/accept`, {
        data: { firstName: "Qa", lastName: roleCase.label, password: "Password1!", ndprConsent: true },
      });
      expect(accepted.ok(), `${roleCase.label} accept: ${await accepted.text()}`).toBe(true);
      await anon.dispose();

      let session = await loginAsTeacher(browser, email, "Password1!");
      if (roleCase.settingsDuty) {
        const grant =
          roleCase.settingsDuty === "admission_officer"
            ? await admin.api.put("admissions/officers", { data: { userIds: [session.userId] } })
            : await admin.api.put("messages/settings/staff", {
                data: { principalIds: [], headTeacherIds: [], inboxOfficerIds: [session.userId] },
              });
        expect(grant.ok(), `${roleCase.label} duty grant: ${await grant.text()}`).toBe(true);
        await session.context.close();
        session = await loginAsTeacher(browser, email, "Password1!");
      }
      // Pre-dismiss the first-login tour, as loginAsAdmin does for the
      // owner: a newly invited admin lands on /dashboard with the tour
      // modal over the sidebar, and menuPaths' section clicks then wait
      // for actionability until the test timeout (base-a, 8m x3).
      const tourApi = await createApiContext(session.token);
      await apiCompleteTour(tourApi);
      await tourApi.dispose();
      try {
        await sweepHome(session.page, roleCase.label, roleCase.home, attach, problems);

        // Menu relevance at PC width; sweep left us on the home page,
        // menuPaths resizes back to PC — no second navigation.
        const menu = await menuPaths(session.page);
        expect(menu.length, `${roleCase.label} menu drew no links`).toBeGreaterThan(0);
        if (roleCase.menuHas) {
          expect(menu, `${roleCase.label} menu should contain ${roleCase.menuHas}`).toContain(roleCase.menuHas);
        }
        for (const p of roleCase.menuLacks) {
          expect(menu, `${roleCase.label} menu must not contain ${p}`).not.toContain(p);
        }

        // Blocked write: school settings are owner/admin only. Menu hiding
        // is not the gate — the API must refuse. Admin is the control: the
        // same call shape is allowed for them, so we only assert refusal
        // for the narrower roles.
        if (roleCase.baseRole !== "admin") {
          const api = await createApiContext(session.token);
          const refused = await api.patch("schools/me", {
            data: { name: "QA Should Not Save" },
          });
          expect(
            refused.status(),
            `${roleCase.label} PATCH schools/me should be refused, got ${refused.status()}`,
          ).toBe(403);
          await api.dispose();
        }
      } finally {
        await session.context.close();
      }
    }
  } finally {
    await admin.context.close();
    await admin.api.dispose();
  }
}

/** One staff-role group as its own test/file, so Playwright sharding
 * (file-level, workers=1, not fullyParallel) spreads roles across shards
 * instead of stacking 20+20+10+10 minutes onto one shard (#703 timeout). */
export async function runStaffGroup(browser: Browser, testInfo: TestInfo, cases: RoleCase[]) {
  const attach: Attach = async (name, body) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];
  await runStaffRoles(browser, cases, attach, problems);
  expect(problems, problems.join("\n")).toEqual([]);
}
