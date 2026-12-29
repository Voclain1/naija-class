import { test } from "@playwright/test";
import { APPOINTMENT_ROLES, runStaffGroup } from "../fixtures/qa-roles.js";

test("QA duties C (admission/inbox): fit, menu, blocked", async ({ browser }, testInfo) => {
  test.setTimeout(8 * 60 * 1000);
  await runStaffGroup(browser, testInfo, APPOINTMENT_ROLES.slice(7));
});
