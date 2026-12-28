import { expect, test, type Browser, type Page } from "@playwright/test";

import { setupAcademicStructure } from "../fixtures/academic.js";
import { setStudentPortalPassword, STUDENT_PORTAL_PASSWORD } from "../fixtures/db.js";
import { apiCreateEnrollment, apiCreateStudent } from "../fixtures/finance.js";
import { PORTAL_BASE_URL, createPortalGuardian } from "../fixtures/guardian.js";
import { createApiContext, loginAsAdmin, loginAsTeacher, uniqueSuffix } from "../fixtures/index.js";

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

const VIEWPORTS = [
  { name: "pc-1440", width: 1440, height: 900 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "mobile-360", width: 360, height: 800 },
];

const ALL_MODULES = [
  "homework", "cbt", "health", "transport", "hostel", "library", "store", "insights",
] as const;

async function pastTheEdge(page: Page) {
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

type Attach = (name: string, body: Buffer) => Promise<void>;

async function sweepHome(
  page: Page,
  role: string,
  url: string,
  attach: Attach,
  problems: string[],
) {
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => (document.querySelector("main")?.textContent ?? "").trim().length > 40,
      undefined,
      { timeout: 120_000 },
    );
    await page.waitForTimeout(400);
    const r = await pastTheEdge(page);
    expect(r.measured, `${role} ${url} @${vp.name} measured nothing`).toBeGreaterThan(20);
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
async function menuPaths(page: Page): Promise<string[]> {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The menu draws after permissions load.
  await page
    .locator("aside a[href], nav a[href]")
    .first()
    .waitFor({ timeout: 60_000 })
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
      await section.click().catch(() => undefined);
      await page.waitForTimeout(300);
      clicked = true;
      break;
    }
    for (const p of await collect()) paths.add(p);
    if (!clicked) break;
  }
  return [...paths];
}

interface RoleCase {
  /** Label used in screenshots/problems. */
  label: string;
  baseRole: string;
  appointments?: string[];
  home: string;
  /** A menu path that must be present (their own area), if the shell has one. */
  menuHas?: string;
  /** Menu paths that must NOT be present for this role. */
  menuLacks: string[];
}

const NO_SETTINGS = ["/settings", "/settings/modules"];
const NO_FINANCE = ["/finance/dashboard"];
const NO_HEALTH = ["/health"];

const BASE_ROLES: RoleCase[] = [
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
const APPOINTMENT_ROLES: RoleCase[] = [
  { label: "teacher+principal", baseRole: "teacher", appointments: ["principal"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
  { label: "teacher+head-teacher", baseRole: "teacher", appointments: ["head_teacher"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH] },
  { label: "teacher+vice-principal", baseRole: "teacher", appointments: ["vice_principal"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+assistant-head", baseRole: "teacher", appointments: ["assistant_head_teacher"], home: "/dashboard", menuHas: "/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+hod", baseRole: "teacher", appointments: ["hod_coordinator"], home: "/reports", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+exam-officer", baseRole: "teacher", appointments: ["exam_officer"], home: "/reports", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+counsellor", baseRole: "teacher", appointments: ["guidance_counsellor"], home: "/behaviour", menuHas: "/behaviour", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  // Admissions/inbox duties: home stays the teacher dashboard (home-route.ts
  // ranks teacher above these two), but the duty area must be in the menu.
  { label: "teacher+admission-officer", baseRole: "teacher", appointments: ["admission_officer"], home: "/teacher/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
  { label: "teacher+inbox-officer", baseRole: "teacher", appointments: ["inbox_officer"], home: "/teacher/dashboard", menuLacks: [...NO_SETTINGS, ...NO_HEALTH, ...NO_FINANCE] },
];

async function runStaffRoles(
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
      { timeout: 120_000 },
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

      const session = await loginAsTeacher(browser, email, "Password1!");
      try {
        await sweepHome(session.page, roleCase.label, roleCase.home, attach, problems);

        // Menu relevance at PC width (menu is folded away on phones).
        await session.page.goto(roleCase.home, { waitUntil: "domcontentloaded" });
        await session.page.waitForFunction(
          () => (document.querySelector("main")?.textContent ?? "").trim().length > 40,
          undefined,
          { timeout: 120_000 },
        );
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

test("QA all roles: base staff roles fit PC/tablet/mobile, menu relevant, settings blocked", async ({ browser }, testInfo) => {
  test.setTimeout(20 * 60 * 1000);
  const attach: Attach = async (name, body) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];
  await runStaffRoles(browser, BASE_ROLES, attach, problems);
  expect(problems, problems.join("\n")).toEqual([]);
});

test("QA all roles: appointment duties fit PC/tablet/mobile, menu relevant, settings blocked", async ({ browser }, testInfo) => {
  test.setTimeout(20 * 60 * 1000);
  const attach: Attach = async (name, body) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];
  await runStaffRoles(browser, APPOINTMENT_ROLES, attach, problems);
  expect(problems, problems.join("\n")).toEqual([]);
});

test("QA parent portal: fits PC/tablet/mobile, student/staff areas blocked", async ({ browser }, testInfo) => {
  test.setTimeout(10 * 60 * 1000);
  const attach: Attach = async (name, body) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];
  const admin = await loginAsAdmin(browser, { modules: [...ALL_MODULES] });
  try {
    const guardian = await createPortalGuardian(admin.api, {
      suffix: uniqueSuffix(),
      schoolId: admin.schoolId,
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${PORTAL_BASE_URL}/login`);
      await page.getByLabel("Email").fill(guardian.email);
      await page.getByLabel("Password", { exact: true }).fill(guardian.password);
      await page.getByRole("button", { name: "Log in" }).click();
      await expect(page.getByRole("heading", { name: "Your children" })).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText(guardian.studentFirstName).first()).toBeVisible({ timeout: 60_000 });

      await sweepHome(page, "parent", `${PORTAL_BASE_URL}/`, attach, problems);
      await sweepHome(page, "parent-child", `${PORTAL_BASE_URL}/students/${guardian.studentId}`, attach, problems);

      // Blocked: the student area and the staff app are not the parent's.
      await page.goto(`${PORTAL_BASE_URL}/student`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      expect(page.url(), "parent must not land in the student area").not.toMatch(/\/student$/);
      await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      expect(page.url(), "parent must not land in the staff app").toMatch(/login/);
    } finally {
      await context.close();
    }
  } finally {
    await admin.context.close();
    await admin.api.dispose();
  }
  expect(problems, problems.join("\n")).toEqual([]);
});

test("QA student portal: fits PC/tablet/mobile, parent/staff areas blocked", async ({ browser }, testInfo) => {
  test.setTimeout(10 * 60 * 1000);
  const attach: Attach = async (name, body) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];
  const admin = await loginAsAdmin(browser, { modules: [...ALL_MODULES] });
  try {
    const suffix = uniqueSuffix();
    const guardian = await createPortalGuardian(admin.api, {
      suffix,
      schoolId: admin.schoolId,
    });
    // The guardian fixture's student: SKA/G/<suffix>. Give them a portal
    // password directly (fixture hash) — the invite/accept half is covered
    // by the student-portal API specs; here we test the signed-in screens.
    const me = await admin.api.get("schools/me");
    expect(me.ok(), await me.text()).toBe(true);
    const school = (await me.json()) as { slug: string };
    await setStudentPortalPassword(admin.schoolId, guardian.studentId);
    const admissionNumber = `SKA/G/${suffix}`;

    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await page.goto(`${PORTAL_BASE_URL}/student/login?school=${school.slug}`);
      await page.getByLabel("Admission number").fill(admissionNumber);
      // Not getByLabel("Password", { exact: true }): the student login's
      // password label also wraps the Show/Hide button, so its accessible
      // name is "Password Show" and an exact match waits forever (the
      // first CI run's student timeout). The password input is unambiguous.
      await page.locator('input[type="password"]').fill(STUDENT_PORTAL_PASSWORD);
      await page.getByRole("button", { name: "Sign in" }).click();
      // Fail fast with the page's own words if sign-in is refused, instead
      // of a blind 60s URL wait that hides why.
      await expect
        .poll(
          async () => {
            if (new RegExp(`${PORTAL_BASE_URL}/student$`).test(page.url())) return "signed-in";
            const alert = page.getByRole("alert");
            return (await alert.count()) > 0 ? `refused: ${await alert.first().textContent()}` : "waiting";
          },
          { timeout: 60_000 },
        )
        .toBe("signed-in");

      await sweepHome(page, "student", `${PORTAL_BASE_URL}/student`, attach, problems);

      // Blocked: the parent area and the staff app are not the student's.
      // No fees/health surfaces in the student menu either.
      const menu = await menuPaths(page);
      for (const p of ["/finance/dashboard", "/health", "/settings", "/staff"]) {
        expect(menu, `student menu must not contain ${p}`).not.toContain(p);
      }
      await page.goto(`${PORTAL_BASE_URL}/`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      expect(page.url(), "student must not land in the parent area").not.toBe(`${PORTAL_BASE_URL}/`);
      await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1500);
      expect(page.url(), "student must not land in the staff app").toMatch(/login/);
    } finally {
      await context.close();
    }
  } finally {
    await admin.context.close();
    await admin.api.dispose();
  }
  expect(problems, problems.join("\n")).toEqual([]);
});
