import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { withTenant } from "@school-kit/db";
import type { LoginResponse, StaffDetailDto, StaffOperationPreviewDto } from "@school-kit/types";

import { assignTeacher, setupAcademicStructure } from "../fixtures/academic.js";
import { createApiContext } from "../fixtures/api.js";
import { loginAsAdmin } from "../fixtures/session.js";
import { inviteAndAcceptTeacher } from "../fixtures/teacher.js";

test.use({ actionTimeout: 20_000 });
const widths = [320, 360, 375, 390, 430, 768, 1024, 1440];

test("Stage A reviews role and lifecycle changes, retries safely, and ends web and mobile sessions", async ({ browser }, info) => {
  test.setTimeout(300_000);
  const admin = await loginAsAdmin(browser);
  const { page, api } = admin;
  const teacher = await inviteAndAcceptTeacher(browser, {
    schoolId: admin.schoolId,
    invitedByUserId: admin.ownerUserId,
    firstName: "Amara",
    lastName: "Example",
  });
  const path = `staff/${teacher.userId}`;
  const previewTransport = process.env.E2E_STAFF_PREVIEW_PROXY === "1";
  const browserApi = previewTransport
    ? new URL("/staff/api/preview-api/", process.env.E2E_WEB_URL ?? "http://localhost:3001").href
    : process.env.E2E_API_URL ?? "http://localhost:4000/api/v1/";
  const webToken = (await teacher.context.cookies()).find((cookie) => cookie.name === "sk_session")?.value;
  if (!webToken) throw new Error("Expected a web staff session.");
  const teacherWeb = await createApiContext(webToken);
  const anonymous = await createApiContext();
  await withTenant(admin.schoolId, (db) => db.school.update({
    where: { id: admin.schoolId }, data: { staffMobileEnabled: true },
  }));

  async function mobileLogin() {
    const response = await anonymous.post("auth/mobile/login", {
      data: { email: teacher.email, password: teacher.password, deviceId: randomUUID(), deviceName: "Staff QA phone" },
    });
    await expect(response).toBeOK();
    const result = await response.json() as LoginResponse;
    if (!("token" in result)) throw new Error("Expected an authenticated mobile session.");
    return createApiContext(result.token);
  }

  const mobile = await mobileLogin();
  try {
    expect((await teacherWeb.get("staff")).status()).toBe(403);
    expect((await teacherWeb.post(`${path}/roles/preview`, { data: { addRoleKeys: ["librarian"] } })).status()).toBe(403);
    const protectedOwner = await api.post(`staff/${admin.ownerUserId}/suspend/preview`, { data: {} });
    expect(protectedOwner.status()).toBe(403);

    await page.goto(`/staff/staff/${admin.ownerUserId}`);
    await page.getByRole("tab", { name: "Roles and access" }).click();
    await expect(page.getByRole("button", { name: "Change role" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Suspend account" })).toHaveCount(0);

    await page.goto(`/staff/staff/${teacher.userId}`);
    await page.getByRole("button", { name: "Edit staff details" }).click();
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("textbox", { name: "Email" })).toHaveCount(0);
    await dialog.getByLabel("Department").fill("School library");
    await dialog.getByLabel("Job title").fill("Library coordinator");
    await dialog.getByLabel("Employment type").selectOption("PART_TIME");
    await dialog.getByLabel("Employment start date").fill("2026-01-12");
    await dialog.getByRole("button", { name: "Save staff details" }).click();
    await expect(dialog).toBeHidden();
    await page.getByRole("tab", { name: "Employment" }).click();
    await expect(page.getByText("School library", { exact: true })).toBeVisible();

    await page.getByRole("tab", { name: "Roles and access" }).click();
    await page.getByRole("button", { name: "Change role" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByRole("checkbox", { name: "Librarian", exact: true }).check();
    await dialog.getByRole("button", { name: "Review impact" }).click();
    await expect(dialog.getByText(/Permissions gained:/)).toBeVisible();

    // Make the first review stale through the real API using a different grant.
    const concurrent = { addRoleKeys: ["bursar"] };
    const preview = await api.post(`${path}/roles/preview`, { data: concurrent });
    await expect(preview).toBeOK();
    const { previewToken } = await preview.json() as StaffOperationPreviewDto;
    await expect(await api.post(`${path}/roles`, {
      data: { ...concurrent, previewToken }, headers: { "Idempotency-Key": randomUUID() },
    })).toBeOK();
    await dialog.getByRole("button", { name: "Confirm role change" }).click();
    await expect(dialog.getByText("The review changed. Review the updated impact before confirming.")).toBeVisible();
    await expect(dialog.getByText(/Roles after:.*Bursar/)).toBeVisible();

    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await dialog.getByRole("button", { name: "Confirm role change" }).scrollIntoViewIfNeeded();
      await expect(dialog.getByRole("button", { name: "Confirm role change" })).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await expect.poll(() => dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth && element.scrollWidth <= element.clientWidth + 1;
      })).toBe(true);
      if (width === 390 || width === 1440) {
        await page.screenshot({ path: info.outputPath(`staff-stage-a-role-${width}.png`), animations: "disabled" });
      }
    }

    // Commit once on the real API, then discard the response before the browser sees it.
    // The UI must replay the same intention using its original key.
    const confirmUrl = new URL(`${path}/roles`, browserApi).href;
    await page.route(confirmUrl, async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      expect(response.ok()).toBeTruthy();
      await route.abort("connectionreset");
    }, { times: 1 });
    await dialog.getByRole("button", { name: "Confirm role change" }).click();
    await expect(dialog.getByRole("button", { name: "Retry confirmation" })).toBeVisible();
    const retry = page.waitForResponse((response) => response.url() === confirmUrl && response.ok());
    await dialog.getByRole("button", { name: "Retry confirmation" }).click();
    expect((await (await retry).json()).replayed).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("tabpanel").getByText(/Teacher.*Librarian|Librarian.*Teacher/)).toBeVisible();
    const mobileAfterRoleChange = await mobile.get("auth/me");
    await expect(mobileAfterRoleChange).toBeOK();
    expect((await mobileAfterRoleChange.json()).roles.map((role: { key: string }) => role.key)).toEqual(
      expect.arrayContaining(["teacher", "librarian", "bursar"]),
    );

    const professional = await api.post("teacher-profiles", {
      data: { userId: teacher.userId, staffNumber: "TRANSPORT-QA" },
    });
    await expect(professional).toBeOK();
    const { id: profileId } = await professional.json() as { id: string };

    const academic = await setupAcademicStructure(api);
    const arm = academic.arms[0]!;
    await expect(await api.patch(`class-arms/${arm.id}`, { data: { classTeacherId: teacher.userId } })).toBeOK();
    await assignTeacher(api, { teacherId: teacher.userId, classArmId: arm.id, subjectId: academic.subjectId, academicYearId: academic.academicYearId });

    await page.getByRole("button", { name: "Change role" }).click();
    await dialog.getByRole("checkbox", { name: "Teacher", exact: true }).uncheck();
    await dialog.getByRole("button", { name: "Review impact" }).click();
    await expect(dialog.getByRole("button", { name: "Confirm role change" })).toHaveCount(0);
    await expect(dialog.getByText(/Class-teacher appointments: JSS/)).toBeVisible();
    await dialog.getByRole("checkbox", { name: "Release teaching responsibilities" }).check();
    await dialog.getByRole("button", { name: "Review with release" }).click();
    await dialog.getByLabel("Reason").fill("Transferred to the school library");
    await dialog.getByRole("button", { name: "Confirm role change" }).click();
    await expect(dialog).toBeHidden();

    let staff = await (await api.get(path)).json() as StaffDetailDto;
    expect(staff.roles.map((role) => role.key).sort()).toEqual(["bursar", "librarian"]);
    expect(staff.academic.activeTeachingAssignmentCount).toBe(0);
    expect(staff.academic.classTeacherArms).toEqual([]);
    await page.getByRole("tab", { name: "Classes and subjects" }).click();
    await expect(page.getByText(/Whole year · Inactive/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Add assignment" })).toHaveCount(0);
    await page.getByRole("tab", { name: "Roles and access" }).click();

    await page.getByRole("button", { name: "Sign out everywhere" }).click();
    await dialog.getByLabel("Reason").fill("Reviewed device access");
    await dialog.getByRole("button", { name: "Sign out everywhere" }).click();
    await expect(dialog).toBeHidden();
    expect((await teacherWeb.get("auth/me")).status()).toBe(401);
    expect((await mobile.get("auth/me")).status()).toBe(401);

    const newMobile = await mobileLogin();
    try {
      await page.getByRole("button", { name: "Suspend account" }).click();
      await dialog.getByRole("button", { name: "Review impact" }).click();
      await expect(dialog.getByText("Sessions to end: 1")).toBeVisible();
      await page.setViewportSize({ width: 390, height: 900 });
      await expect.poll(() => dialog.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= window.innerWidth && element.scrollWidth <= element.clientWidth + 1;
      })).toBe(true);
      await page.screenshot({ path: info.outputPath("staff-stage-a-suspend-390.png"), animations: "disabled" });
      await dialog.getByLabel("Reason").fill("Temporary access hold");
      await dialog.getByLabel("Your current password").fill("incorrect-test-password");
      await dialog.getByRole("button", { name: "Suspend account" }).click();
      await expect(dialog.getByRole("alert")).toBeVisible();
      await expect(dialog.getByLabel("Your current password")).toHaveValue("");
      await dialog.getByLabel("Your current password").fill(admin.password);
      await dialog.getByRole("button", { name: "Suspend account" }).click();
      await expect(dialog).toBeHidden();
      expect((await newMobile.get("auth/me")).status()).toBe(401);
    } finally {
      await newMobile.dispose();
    }

    await page.getByRole("button", { name: "Reactivate account" }).click();
    await dialog.getByRole("button", { name: "Review impact" }).click();
    await dialog.getByRole("button", { name: "Reactivate account" }).click();
    await expect(dialog).toBeHidden();
    staff = await (await api.get(path)).json() as StaffDetailDto;
    expect(staff.lifecycleState).toBe("ACTIVE");
    expect(staff.academic.activeTeachingAssignmentCount).toBe(0);
    await page.getByRole("tab", { name: "Activity" }).click();
    await expect(page.getByText("Account suspended", { exact: true })).toBeVisible();
    await expect(page.getByText("Account reactivated", { exact: true })).toBeVisible();
    await expect(page.getByText("Signed out of all devices", { exact: true })).toBeVisible();
    await expect(page.getByText("Transferred to the school library", { exact: true })).toBeVisible();

    const legacyMobile = await mobileLogin();
    try {
      const response = await page.evaluate(async ({ url, password }) => {
        const result = await fetch(url, {
          method: "DELETE",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reason: "Legacy compatibility check", currentPassword: password }),
        });
        return result.status;
      }, { url: new URL(`teacher-profiles/${profileId}`, browserApi).href, password: admin.password });
      expect(response).toBe(204);
      const revocation = await legacyMobile.get("auth/me");
      expect(revocation.status()).toBe(401);
      expect((await revocation.json()).error.code).toBe("USER_INACTIVE");
      const updated = await (await api.get(path)).json() as StaffDetailDto;
      expect(updated.lifecycleState).toBe("SUSPENDED");
      expect(updated.professionalProfile?.profileId).toBe(profileId);
    } finally {
      await legacyMobile.dispose();
    }
  } finally {
    await Promise.all([mobile.dispose(), teacherWeb.dispose(), anonymous.dispose(), teacher.context.close(), admin.context.close(), api.dispose()]);
  }
});

test("directory export, filtering and activity work across API pages", async ({ browser }) => {
  const admin = await loginAsAdmin(browser);
  const { page, api } = admin;
  try {
    await withTenant(admin.schoolId, (db) => db.user.createMany({
      data: Array.from({ length: 102 }, (_, index) => ({
        schoolId: admin.schoolId,
        firstName: `Test roster ${String(index).padStart(3, "0")}`,
        lastName: "Page fixture",
      })),
    }));
    const response = await api.get("staff?page=2&pageSize=100");
    await expect(response).toBeOK();
    expect((await response.json()).meta.total).toBe(103);
    await page.goto("/staff/staff");
    await expect(page.getByRole("navigation", { name: "Staff pages" }).getByText("Page 1 of 5")).toBeVisible();
    await page.getByRole("button", { name: "Export" }).click();
    const file = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "CSV" }).click();
    const path = await (await file).path();
    if (!path) throw new Error("Expected a CSV file.");
    expect(await readFile(path, "utf8")).toContain("Test roster 101 Page fixture");
    await page.getByRole("searchbox", { name: "Search", exact: true }).fill("Test roster 101 Page fixture");
    await expect(page.getByRole("button", { name: "Test roster 101 Page fixture", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Staff pages" }).getByText("1–1 of 1")).toBeVisible();

    for (let index = 1; index <= 26; index++) {
      await expect(await api.patch(`staff/${admin.ownerUserId}`, {
        data: { department: `Activity fixture ${index}` },
      })).toBeOK();
    }
    await page.goto(`/staff/staff/${admin.ownerUserId}`);
    await page.getByRole("tab", { name: "Activity" }).click();
    const activity = page.getByRole("tabpanel");
    await expect(activity.getByRole("listitem")).toHaveCount(25);
    await activity.getByRole("button", { name: "Next" }).click();
    await expect(activity.getByText("Page 2 of 2")).toBeVisible();
    await expect(activity.getByRole("listitem")).toHaveCount(1);
  } finally {
    await Promise.all([admin.context.close(), api.dispose()]);
  }
});
