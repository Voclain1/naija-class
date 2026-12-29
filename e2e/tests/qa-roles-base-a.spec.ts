import { test } from "@playwright/test";
import { BASE_ROLES, runStaffGroup } from "../fixtures/qa-roles.js";

test("QA base roles A (admin/teacher/bursar/health): fit, menu, blocked", async ({ browser }, testInfo) => {
  test.setTimeout(8 * 60 * 1000);
  await runStaffGroup(browser, testInfo, BASE_ROLES.slice(0, 4));
});
