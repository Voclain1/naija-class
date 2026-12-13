import { expect, test, type APIRequestContext } from "@playwright/test";

import { basePrisma, withTenant } from "@school-kit/db";

import { loginAsAdmin } from "../fixtures/index.js";
import { PORTAL_BASE_URL } from "../fixtures/guardian.js";

// Served search-eligibility behaviour (docs/technical-seo.md; PR #572,
// maintainer amendment 2026-12-13): classification is operator-only, and
// these assertions run against the real served responses — page metadata,
// the sitemap index, the per-school sitemap, the staff robots redirect
// chain — not against the predicate in isolation.
//
//   1. An ACTIVE, unflagged school is indexable: in the sitemap index,
//      per-school sitemap served, no noindex on its front page.
//   2. An operator flags it internal-test (reason required, audited):
//      front page still serves in full with noindex, it leaves the index,
//      its per-school sitemap 404s.
//   3. The operator clears the flag: search eligibility is restored under
//      the same slug, no rename.
//   4. Staff host: /robots.txt 307s to /staff/robots.txt (200, auth pages
//      allowed so their noindex is seen, everything else disallowed),
//      /staff/login serves noindex, and a private route still gates an
//      unauthenticated visitor to login.

const DOMAIN = process.env.SCHOOL_ADDRESS_DOMAIN || "localhost:3002";
const WEB_BASE_URL = process.env.E2E_WEB_URL ?? "http://localhost:3001";

async function setInternalTest(api: APIRequestContext, schoolId: string, value: boolean, reason: string) {
  const res = await api.patch(`platform-admin/schools/${schoolId}/internal-test`, {
    data: { isInternalTestSchool: value, reason },
  });
  expect(res.ok(), await res.text()).toBe(true);
  expect(await res.json()).toEqual({ schoolId, isInternalTestSchool: value });
}

test("operator flagging removes a school from search without breaking it, and clearing restores it", async ({ browser }) => {
  test.setTimeout(5 * 60 * 1000);
  const target = await loginAsAdmin(browser);
  const school = await basePrisma.school.findUniqueOrThrow({
    where: { id: target.schoolId },
    select: { slug: true, name: true, status: true, isInternalTestSchool: true },
  });
  expect(school.status).toBe("ACTIVE");
  expect(school.isInternalTestSchool).toBe(false);

  // The operator: a platform admin in a different school, signed in after
  // the flag is set so the session is minted for a platform admin.
  const operatorSeed = await loginAsAdmin(browser);
  await withTenant(operatorSeed.schoolId, (db) =>
    db.user.update({ where: { id: operatorSeed.ownerUserId }, data: { isPlatformAdmin: true } }),
  );
  const operator = await loginAsAdmin(browser, { email: operatorSeed.email, password: operatorSeed.password });

  const visitor = await browser.newContext();
  try {
    const page = await visitor.newPage();
    const frontPage = `${PORTAL_BASE_URL}/school/${school.slug}`;
    // The sitemap INDEX names each school's sitemap at its canonical
    // address (schoolSeoUrls). This harness never sets
    // SCHOOL_ADDRESSES_LIVE, so school addresses are not live here and the
    // canonical form is the portal's — asserting the school-host form
    // would fail against correct behaviour ("never a URL that does not
    // work yet"). The school-host routes themselves are still served, and
    // are asserted below via the Host header rather than DNS for
    // "<slug>.localhost", which only the browser resolves reliably
    // (school-hosted-apps.spec.ts covers that in the browser).
    const indexEntry = `${PORTAL_BASE_URL}/school/${school.slug}/sitemap.xml`;
    const schoolHost = { headers: { host: `${school.slug}.${DOMAIN}` } };
    const schoolSitemapStatus = async () =>
      (await visitor.request.get(`${PORTAL_BASE_URL}/sitemap.xml`, schoolHost)).status();

    // 1. Indexable by default.
    await page.goto(frontPage);
    await expect(page.getByRole("heading", { level: 1, name: school.name })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow$/);
    let index = await (await visitor.request.get(`${PORTAL_BASE_URL}/sitemap.xml`)).text();
    expect(index).toContain(indexEntry);
    expect(await schoolSitemapStatus()).toBe(200);

    // Classification without a reason is refused, and nothing changes.
    const refused = await operator.api.patch(`platform-admin/schools/${target.schoolId}/internal-test`, {
      data: { isInternalTestSchool: true },
    });
    expect(refused.status()).toBe(400);

    // 2. Flagged: functional but noindex, out of both sitemaps.
    await setInternalTest(operator.api, target.schoolId, true, "E2E fixture: verified internal test tenant");
    await page.goto(frontPage);
    await expect(page.getByRole("heading", { level: 1, name: school.name })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    index = await (await visitor.request.get(`${PORTAL_BASE_URL}/sitemap.xml`)).text();
    expect(index).not.toContain(indexEntry);
    expect(await schoolSitemapStatus()).toBe(404);
    // The school's own robots file still names its canonical sitemap.
    const schoolRobots = await (await visitor.request.get(`${PORTAL_BASE_URL}/robots.txt`, schoolHost)).text();
    expect(schoolRobots).toContain(`Sitemap: http://${school.slug}.${DOMAIN}/sitemap.xml`);

    // 3. Restored under the same slug.
    await setInternalTest(operator.api, target.schoolId, false, "E2E fixture: verified legitimate school");
    await page.goto(frontPage);
    await expect(page.getByRole("heading", { level: 1, name: school.name })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow$/);
    index = await (await visitor.request.get(`${PORTAL_BASE_URL}/sitemap.xml`)).text();
    expect(index).toContain(indexEntry);
    expect(await schoolSitemapStatus()).toBe(200);
    const after = await basePrisma.school.findUniqueOrThrow({
      where: { id: target.schoolId },
      select: { slug: true, isInternalTestSchool: true },
    });
    expect(after).toEqual({ slug: school.slug, isInternalTestSchool: false });
  } finally {
    await visitor.close();
    await operator.context.close();
    await operatorSeed.context.close();
    await target.context.close();
  }
});

test("staff host robots chain keeps auth pages crawlable for noindex and private routes gated", async ({ browser }) => {
  test.setTimeout(3 * 60 * 1000);
  const visitor = await browser.newContext();
  try {
    // The chain itself: host root 307s to the policy under the basePath.
    const hop = await visitor.request.get(`${WEB_BASE_URL}/robots.txt`, { maxRedirects: 0 });
    expect(hop.status()).toBe(307);
    expect(hop.headers()["location"]).toContain("/staff/robots.txt");

    const policy = await visitor.request.get(`${WEB_BASE_URL}/staff/robots.txt`);
    expect(policy.status()).toBe(200);
    const body = await policy.text();
    for (const allowed of ["/staff/login", "/staff/signup", "/staff/forgot-password", "/staff/super-admin/login"]) {
      expect(body, allowed).toContain(`Allow: ${allowed}`);
    }
    expect(body).toContain("Disallow: /");
    // The app home is never allowed: Allow: /staff/ would prefix-match all.
    expect(body).not.toMatch(/^Allow: \/staff\/$/m);

    // Crawlable so the noindex is seen — and the noindex is really served.
    const page = await visitor.newPage();
    await page.goto(`${WEB_BASE_URL}/staff/login`);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/, { timeout: 60_000 });

    // Private routes stay gated: no authenticated HTML for a visitor.
    await page.goto(`${WEB_BASE_URL}/staff/students`);
    await expect(page).toHaveURL(/\/staff\/login/, { timeout: 60_000 });
  } finally {
    await visitor.close();
  }
});
