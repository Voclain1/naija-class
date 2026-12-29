import { expect, test } from "@playwright/test";
import { ALL_MODULES, sweepHome, type Attach } from "../fixtures/qa-roles.js";
import { PORTAL_BASE_URL, createPortalGuardian } from "../fixtures/guardian.js";
import { loginAsAdmin, uniqueSuffix } from "../fixtures/index.js";

// Parent half of #703; staff/student live in qa-roles-*.spec.ts so each
// file shards separately (one stacked file timed out shard 3/5 at 40m).

test("QA parent portal: fits PC/tablet/mobile, student/staff areas blocked", async ({ browser }, testInfo) => {
  test.setTimeout(6 * 60 * 1000);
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
      await expect(page.getByRole("heading", { name: "Your children" })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText(guardian.studentFirstName).first()).toBeVisible({ timeout: 30_000 });

      await sweepHome(page, "parent", `${PORTAL_BASE_URL}/`, attach, problems);
      await sweepHome(page, "parent-child", `${PORTAL_BASE_URL}/students/${guardian.studentId}`, attach, problems);

      // Blocked: the student area and the staff app are not the parent's.
      await page.goto(`${PORTAL_BASE_URL}/student`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
      expect(page.url(), "parent must not land in the student area").not.toMatch(/\/student$/);
      await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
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

