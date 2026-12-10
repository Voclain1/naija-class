import { expect, test } from "@playwright/test";

import { setupAcademicStructure } from "../fixtures/academic.js";
import { apiListSubjects, createApiContext } from "../fixtures/api.js";
import { seedTeacherInvitation } from "../fixtures/db.js";
import { loginAsAdmin } from "../fixtures/session.js";
import { inviteAndAcceptTeacher } from "../fixtures/teacher.js";
import { uniqueSuffix } from "../fixtures/unique.js";

const widths = [320, 360, 375, 390, 430, 768, 1024, 1440];

test.use({ actionTimeout: 20_000 });

test("owner finds staff, edits their profile and manages an invitation", async ({ browser }, info) => {
  test.setTimeout(300_000);
  const admin = await loginAsAdmin(browser);
  const { page, api } = admin;
  const suffix = uniqueSuffix();

  try {
    const teacher = await inviteAndAcceptTeacher(browser, {
      schoolId: admin.schoolId,
      invitedByUserId: admin.ownerUserId,
      firstName: "Mariam",
      lastName: "Fictional",
    });
    try {
      const token = (await teacher.context.cookies()).find((cookie) => cookie.name === "sk_session")?.value;
      expect(token).toBeTruthy();
      const teacherApi = await createApiContext(token);
      try {
        expect((await teacherApi.get("users")).status()).toBe(403);
      } finally {
        await teacherApi.dispose();
      }
    } finally {
      await teacher.context.close();
    }
    const invite = await api.post("users/invite", {
      data: { email: `second-${suffix}@school-kit.test`, firstName: "Second", lastName: "Fictional", roleKey: "teacher" },
    });
    await expect(invite).toBeOK();

    await page.goto("/staff/staff");
    const search = page.getByRole("searchbox", { name: "Search" });
    await expect(page.getByRole("link", { name: "Mariam Fictional" })).toBeVisible();
    await search.fill(teacher.email);
    await expect(page.getByText("Second Fictional", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByLabel("Account status").selectOption("ACTIVE");
    await expect(page.getByRole("link", { name: "Mariam Fictional" })).toBeVisible();
    await expect(page.getByText("Second Fictional", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filters" }).click();

    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      const actions = page.getByRole("button", { name: "Actions for Second Fictional" });
      await actions.focus();
      await actions.press("Enter");
      await expect(page.getByRole("menuitem", { name: "Manage invitation" })).toBeInViewport();
      await page.keyboard.press("Escape");
      await expect(actions).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (width === 390 || width === 1440) {
        await page.screenshot({ path: info.outputPath(`staff-directory-${width}.png`), fullPage: true });
      }
    }

    await page.getByRole("link", { name: "Mariam Fictional" }).click();
    await page.getByRole("tab", { name: "Roles and access" }).click();
    await expect(page.getByRole("tabpanel").getByText("Teacher", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Create profile" }).click();
    await page.getByRole("button", { name: "Create profile" }).click();
    await expect(page.getByText("Staff number is required.")).toBeVisible();
    await page.getByLabel("Staff number").fill(`QA-${suffix}`);
    await page.getByRole("button", { name: "Create profile" }).click();
    await page.getByRole("tab", { name: "Employment" }).click();
    await expect(page.getByRole("tabpanel").getByText(`QA-${suffix}`, { exact: true })).toBeVisible();

    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.getByRole("link", { name: "Edit profile" })).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (width === 390 || width === 1440) {
        await page.screenshot({ path: info.outputPath(`staff-profile-${width}.png`), fullPage: true });
      }
    }

    const academic = await setupAcademicStructure(api);
    const arm = academic.arms[0]!;
    const subject = (await apiListSubjects(api)).find((item) => item.code === "math");
    if (!subject) throw new Error("Expected the seeded Mathematics subject for JSS.");
    await expect(await api.patch(`class-arms/${arm.id}`, { data: { classTeacherId: teacher.userId } })).toBeOK();
    await page.reload();
    await page.getByRole("tab", { name: "Classes and subjects" }).click();
    await expect(page.getByText(arm.name, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add assignment" }).click();
    await page.getByLabel("Class arm").selectOption(arm.id);
    await page.getByLabel("Subject", { exact: true }).selectOption(subject.id);
    await page.getByRole("button", { name: "Add assignment" }).click();
    const removeAssignment = page.getByRole("button", { name: `Remove ${academic.subjectName} in ${arm.name}` });
    await expect(removeAssignment).toBeVisible();
    const confirmRemoval = page.waitForEvent("dialog").then((dialog) => dialog.accept());
    await removeAssignment.click();
    await confirmRemoval;
    await expect(removeAssignment).toHaveCount(0);

    await page.getByRole("link", { name: "Edit profile" }).click();
    await page.getByLabel("Specialty").fill("Mathematics");
    const discard = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
    await page.getByRole("link", { name: "Cancel" }).click();
    await discard;
    await expect(page.getByLabel("Specialty")).toHaveValue("Mathematics");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText(/Mathematics/)).toBeVisible();
    await page.getByRole("link", { name: "Back to staff" }).click();
    await search.fill(`QA-${suffix}`);
    await expect(page.getByRole("link", { name: "Mariam Fictional" })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await page.getByLabel("Class teacher for").selectOption(arm.id);
    await expect(page.getByRole("link", { name: "Mariam Fictional" })).toBeVisible();
    await expect(page.getByText("Second Fictional", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filters" }).click();

    await page.setViewportSize({ width: 320, height: 720 });
    await page.getByRole("button", { name: "Actions for Second Fictional" }).click();
    await page.getByRole("menuitem", { name: "Manage invitation" }).click();
    await page.getByRole("button", { name: "New link" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("The current invitation link will stop working.")).toBeVisible();
    await page.screenshot({ path: info.outputPath("staff-invitation-320.png") });
    await dialog.getByRole("button", { name: "Issue new link" }).click();
    await expect(dialog.getByRole("textbox", { name: "New invitation link" })).toBeVisible();
    await dialog.getByRole("button", { name: "Revoke invitation" }).click();
    await dialog.getByRole("button", { name: "Revoke invitation" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Second Fictional", { exact: true })).toHaveCount(0);
  } finally {
    await api.dispose();
    await admin.context.close();
  }
});

test("directory pages pending invitations without narrowing search to the current page", async ({ browser }) => {
  const admin = await loginAsAdmin(browser);
  const { page, api } = admin;
  const suffix = uniqueSuffix();
  try {
    for (let number = 1; number <= 26; number++) {
      const index = String(number).padStart(2, "0");
      await seedTeacherInvitation({
        schoolId: admin.schoolId,
        invitedByUserId: admin.ownerUserId,
        firstName: "Example",
        lastName: `Staff ${index}`,
        email: `staff-${index}-${suffix}@school-kit.test`,
      });
    }
    await page.goto("/staff/staff");
    await page.getByLabel("Account status").selectOption("invited");
    await page.getByLabel("Role", { exact: true }).selectOption("teacher");
    const pagination = page.getByRole("navigation", { name: "Staff pages" });
    await expect(pagination.getByText("Page 1 of 2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Example Staff 26" })).toHaveCount(0);
    await pagination.getByRole("button", { name: "Next page" }).click();
    await expect(pagination.getByText("Page 2 of 2")).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Example Staff 26" })).toBeVisible();
    await page.getByRole("searchbox", { name: "Search", exact: true }).fill("Example Staff 01");
    await expect(page.getByRole("button", { name: "Actions for Example Staff 01" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Example Staff 26" })).toHaveCount(0);
    await expect(pagination.getByText("1–1 of 1")).toBeVisible();
  } finally {
    await api.dispose();
    await admin.context.close();
  }
});
