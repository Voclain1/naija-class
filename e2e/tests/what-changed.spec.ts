import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "../fixtures/index.js";

// /what-changed (docs/modules/what-changed.md): signed-in staff read new
// features and important fixes in plain words; signed-out visitors get no
// content; search engines get noindex in the page metadata AND in the
// X-Robots-Tag header, including on the signed-out redirect.

const WEB_BASE_URL = process.env.E2E_WEB_URL ?? "http://localhost:3001";
const PAGE_URL = `${WEB_BASE_URL}/staff/what-changed`;

test("signed-in staff can read what changed, and the page is noindex", async ({ browser }) => {
  test.setTimeout(3 * 60 * 1000);
  const session = await loginAsAdmin(browser);
  try {
    const response = await session.page.goto(PAGE_URL);
    expect(response?.headers()["x-robots-tag"]).toContain("noindex");

    await expect(
      session.page.getByRole("heading", { level: 1, name: "What's new" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(
      session.page.getByRole("heading", { name: "31 December 2026" }),
    ).toBeVisible();
    for (const heading of ["New", "Improved", "Fixed"]) {
      await expect(session.page.getByRole("heading", { name: heading }).first()).toBeVisible();
    }
    await expect(
      session.page.getByText("Branches — two schools, one administrator"),
    ).toBeVisible();
    await expect(
      session.page.getByText("More staff roles that match real schools"),
    ).toBeVisible();
    await expect(session.page.locator('meta[name="robots"]')).toHaveAttribute(
      "content",
      /noindex/,
    );
  } finally {
    await session.context.close();
  }
});

test("signed-out visitors are sent to sign-in and served no content", async ({ browser }) => {
  test.setTimeout(3 * 60 * 1000);
  const visitor = await browser.newContext();
  try {
    // The redirect itself carries the noindex header: a crawler that is
    // disallowed in robots.txt never fetches the page to see its metadata.
    const hop = await visitor.request.get(PAGE_URL, { maxRedirects: 0 });
    expect(hop.status()).toBe(307);
    expect(hop.headers()["location"]).toContain("/staff/login");
    expect(hop.headers()["location"]).toContain("next=%2Fwhat-changed");
    expect(hop.headers()["x-robots-tag"]).toContain("noindex");
    expect(await hop.text()).not.toContain("More staff roles");

    const page = await visitor.newPage();
    await page.goto(PAGE_URL);
    await expect(page).toHaveURL(/\/staff\/login/, { timeout: 60_000 });
    await expect(page.getByText("More staff roles that match real schools")).toHaveCount(0);
  } finally {
    await visitor.close();
  }
});
