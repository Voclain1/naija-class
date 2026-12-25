import { expect, test } from "@playwright/test";

import { loginAsAdmin, uniqueSuffix } from "../fixtures/index.js";

// Detail-slideover wave 2: Students and Admissions rows open a panel over
// the list (filters/scroll preserved, ?student= / ?application= deep
// link, Prev/Next inside the filtered list, Back and Esc close, full page
// one tap away). Fictional throwaway school throughout.

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 1),
]);

async function ok<T>(
  res: {
    ok(): boolean;
    status(): number;
    text(): Promise<string>;
    json(): Promise<unknown>;
  },
  label: string,
): Promise<T> {
  if (!res.ok()) throw new Error(`${label}: ${res.status()} ${await res.text()}`);
  return (await res.json()) as T;
}

test("students: row opens the slideover, Next steps the roster, Back and Esc close", async ({
  browser,
}) => {
  test.setTimeout(6 * 60 * 1000);
  const suffix = uniqueSuffix();
  const admin = await loginAsAdmin(browser);
  try {
    const page = admin.page;
    for (const [firstName, day] of [
      ["Adaeze", "2014-03-14"],
      ["Bola", "2014-06-20"],
    ] as const) {
      await ok(
        await admin.api.post("students", {
          data: {
            firstName,
            lastName: `Slideover${suffix}`.slice(0, 40),
            gender: "FEMALE",
            dateOfBirth: day,
            admissionNumber: `ADM/SLIDE/${firstName}/${suffix}`,
            guardian: {
              firstName: "Ngozi",
              lastName: "Slideover",
              relationship: "MOTHER",
              phone: "08031112222",
            },
          },
        }),
        `create ${firstName}`,
      );
    }

    await page.goto("/students");
    // Roster order is by id, so either student may be first: open the
    // first row and step to the other.
    const firstLink = page
      .getByRole("link", { name: new RegExp(`Slideover${suffix}, (Adaeze|Bola)`) })
      .first();
    const firstName = (await firstLink.textContent())!.includes("Adaeze")
      ? "Adaeze"
      : "Bola";
    const otherName = firstName === "Adaeze" ? "Bola" : "Adaeze";
    await firstLink.click();
    const dialog = page.getByRole("dialog", { name: "Student detail" });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/[?&]student=/);
    await expect(
      dialog.getByRole("heading", { name: new RegExp(firstName) }),
    ).toBeVisible();
    await expect(dialog.getByText("Parent or guardian")).toBeVisible();
    await expect(dialog.getByText("1 of 2")).toBeVisible();

    // Next steps within the roster; the URL replaces, so one Back closes.
    await dialog.getByRole("button", { name: "Next student" }).click();
    await expect(
      dialog.getByRole("heading", { name: new RegExp(otherName) }),
    ).toBeVisible();
    await expect(dialog.getByText("2 of 2")).toBeVisible();
    await page.goBack();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/students$/);

    // Deep link reopens; Esc closes; the roster is still there behind it.
    const href = await page
      .getByRole("link", { name: new RegExp(`Slideover${suffix}, ${otherName}`) })
      .getAttribute("href");
    expect(href).toContain("?student=");
    await page.goto(href!);
    await expect(
      dialog.getByRole("heading", { name: new RegExp(otherName) }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // 390px: the sheet is full-width and nothing scrolls sideways.
    await page.setViewportSize({ width: 390, height: 844 });
    await page
      .getByRole("link", { name: new RegExp(`Slideover${suffix}, ${firstName}`) })
      .click();
    await expect(dialog).toBeVisible();
    const box = await dialog.locator("aside").boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThanOrEqual(390);
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(sideways).toBe(false);
    await dialog.getByRole("link", { name: "Open full profile" }).click();
    await expect(page).toHaveURL(/\/students\/[0-9a-f-]{36}$/);
  } finally {
    await admin.context.close();
    await admin.api.dispose();
  }
});

test("admissions: row opens the slideover with the documents checklist and decision actions", async ({
  browser,
}) => {
  test.setTimeout(6 * 60 * 1000);
  const suffix = uniqueSuffix();
  const admin = await loginAsAdmin(browser);
  try {
    const page = admin.page;
    const settings = await ok<{
      applyPath: string;
      classLevels: { id: string }[];
    }>(await admin.api.get("admissions/settings"), "settings");
    const slug = settings.applyPath.split("/").pop()!;

    // Require the photo and birth certificate; send only the photo, so
    // the checklist must read 50% with the birth certificate missing.
    await page.goto("/settings/admissions");
    await page.getByLabel("Passport photograph").selectOption("REQUIRED");
    await page.getByLabel("Birth certificate").selectOption("REQUIRED");
    await page.getByRole("button", { name: "Save admissions settings" }).click();
    await expect(page.getByText("Admissions settings saved.")).toBeVisible();

    // The public form enforces required documents, so this application is
    // sent with both and the birth-certificate row is then removed through
    // a second application with the requirement relaxed — simpler: relax,
    // apply with the photo, re-require. The checklist is computed from the
    // school's current form either way.
    await page.getByLabel("Birth certificate").selectOption("OPTIONAL");
    await page.getByRole("button", { name: "Save admissions settings" }).click();
    await expect(page.getByText("Admissions settings saved.")).toBeVisible();
    const sent = await ok<{ reference: string }>(
      await admin.api.post(`apply/${slug}`, {
        multipart: {
          data: JSON.stringify({
            classLevelId: settings.classLevels[0]!.id,
            child: {
              firstName: "Chiamaka",
              lastName: `Slideover${suffix}`.slice(0, 40),
              dateOfBirth: "2015-06-02",
              gender: "FEMALE",
            },
            guardian: {
              firstName: "Ifeoma",
              lastName: "Slideover",
              relationship: "MOTHER",
              phone: "08031112222",
              email: `ifeoma-slideover-${suffix}@example.test`,
            },
            answers: {},
            consent: true,
          }),
          photo: { name: "photo.png", mimeType: "image/png", buffer: PNG },
        },
      }),
      "apply",
    );
    await page.getByLabel("Birth certificate").selectOption("REQUIRED");
    await page.getByRole("button", { name: "Save admissions settings" }).click();
    await expect(page.getByText("Admissions settings saved.")).toBeVisible();

    await page.goto("/admissions");
    await page.getByText(new RegExp(`Chiamaka Slideover${suffix}`)).click();
    const dialog = page.getByRole("dialog", { name: "Application detail" });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/[?&]application=/);
    await expect(dialog.getByText(sent.reference)).toBeVisible();
    await expect(dialog.getByText("50%")).toBeVisible();
    await expect(dialog.getByText(/Still missing: Birth certificate/)).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Open Passport photograph" }),
    ).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Decision" })).toBeVisible();

    await page.goBack();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/admissions$/);
  } finally {
    await admin.context.close();
    await admin.api.dispose();
  }
});
