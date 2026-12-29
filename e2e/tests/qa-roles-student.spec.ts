import { expect, test } from "@playwright/test";
import { ALL_MODULES, menuPaths, sweepHome, type Attach } from "../fixtures/qa-roles.js";
import { setStudentPortalPassword, STUDENT_PORTAL_PASSWORD } from "../fixtures/db.js";
import { PORTAL_BASE_URL, createPortalGuardian } from "../fixtures/guardian.js";
import { loginAsAdmin, uniqueSuffix } from "../fixtures/index.js";

// Student half of #703; see qa-all-roles-menu-blocked.spec.ts (parent).

test("QA student portal: fits PC/tablet/mobile, parent/staff areas blocked", async ({ browser }, testInfo) => {
  test.setTimeout(6 * 60 * 1000);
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
          { timeout: 30_000 },
        )
        .toBe("signed-in");

      await sweepHome(page, "student", `${PORTAL_BASE_URL}/student`, attach, problems, 10);

      // Blocked: the parent area and the staff app are not the student's.
      // No fees/health surfaces in the student menu either.
      const menu = await menuPaths(page);
      for (const p of ["/finance/dashboard", "/health", "/settings", "/staff"]) {
        expect(menu, `student menu must not contain ${p}`).not.toContain(p);
      }
      await page.goto(`${PORTAL_BASE_URL}/`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
      expect(page.url(), "student must not land in the parent area").not.toBe(`${PORTAL_BASE_URL}/`);
      await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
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
