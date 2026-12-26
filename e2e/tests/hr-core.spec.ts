import { test, expect } from "@playwright/test";
import { loginAsAdmin } from "../fixtures/session.js";
import { setSchoolPlan } from "../fixtures/db.js";
import { uniqueSuffix } from "../fixtures/unique.js";

test("hr core entitlement departments onboarding probation import", async ({ browser }, info) => {
  const { context, page, api, schoolId } = await loginAsAdmin(browser);
  const suffix = uniqueSuffix();
  try {
    // Fresh schools are FREE: HR is not entitled until paid or pioneer grant.
    const before = await (await api.get("hr/entitlement")).json();
    expect(before.entitled).toBe(false);
    await page.goto("/hr");
    await expect(page.getByText("HR is not included in your current plan")).toBeVisible();

    await setSchoolPlan(schoolId, "STARTER");
    const after = await (await api.get("hr/entitlement")).json();
    expect(after).toMatchObject({ entitled: true, plan: "STARTER", source: "paid" });
    await page.goto("/hr");
    await expect(page.getByRole("heading", { name: "HR", exact: true })).toBeVisible();

    await page.getByLabel("New department name").fill(`Primary ${suffix}`);
    await page.getByRole("button", { name: "Add department" }).click();
    await expect(page.getByText(`Primary ${suffix} (0)`)).toBeVisible();

    await page.getByLabel("First name").fill("Adaeze");
    await page.getByLabel("Last name").fill(`Okafor${suffix}`);
    await page.getByLabel("Job title").fill("Class Teacher");
    await page.getByLabel("Employee email").fill(`adaeze${suffix}@example.test`);
    await page.getByLabel("Start date").fill("2027-01-05");
    await page.getByLabel("Department", { exact: true }).selectOption({ label: `Primary ${suffix}` });
    await page.getByRole("button", { name: "Add employee" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: `Adaeze Okafor${suffix}` })).toBeVisible();
    await expect(dialog.getByText("Onboarding (0/6)")).toBeVisible();
    await expect(dialog.getByText("Documents (0/4 verified)")).toBeVisible();
    await expect(page).toHaveURL(/employee=/);

    await dialog.getByRole("button", { name: "Mark done" }).first().click();
    await expect(dialog.getByText("Onboarding (1/6)")).toBeVisible();

    const docSelect = dialog.locator("select[aria-label^='Document status for']").first();
    await docSelect.selectOption("VERIFIED");
    await expect(dialog.getByText("Documents (1/4 verified)")).toBeVisible();

    await page.screenshot({ path: info.outputPath("hr-core-preview.png"), fullPage: true });

    await dialog.getByRole("button", { name: "Confirm probation" }).click();
    await expect(dialog.getByText("Probation confirmed. Employee is now active.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByLabel("Employee CSV").fill([
      "firstName,lastName,jobTitle,startDate,departmentName,email",
      `Chidi,Eze${suffix},Mathematics Teacher,2027-01-12,Secondary ${suffix},chidi${suffix}@example.test`,
      `Adaeze,Okafor${suffix},Class Teacher,2027-01-05,Primary ${suffix},adaeze${suffix}@example.test`,
    ].join("\n"));
    await page.getByRole("button", { name: "Import employees" }).click();
    await expect(page.getByText(/Import complete: 1 created, 1 skipped/)).toBeVisible();
    await expect(page.getByRole("region", { name: "Employees" }).getByText(`Chidi Eze${suffix}`)).toBeVisible();
    await expect(page.getByText(`Secondary ${suffix} (1)`)).toBeVisible();
  } finally {
    await context.close();
  }
});
