import { expect, test, type Page } from "@playwright/test";

import { setupAcademicStructure } from "../fixtures/academic.js";
import { seedTeacherInvitation } from "../fixtures/db.js";
import { apiCreateEnrollment, apiCreateStudent } from "../fixtures/finance.js";
import { createApiContext, loginAsAdmin, loginAsTeacher } from "../fixtures/index.js";
import { uniqueSuffix } from "../fixtures/unique.js";

// Device QA, automated (2026-12-28): PC, tablet and phone widths, more than
// one staff role, header AND main.
//
// Why this exists beside phone-fit.spec.ts: that suite measures `main *` at
// 390/430px as the owner. It never measures the topbar — so the Install app
// button added in #700 could push the account control off a 360px phone and
// no test would notice. It also never checks tablet/PC, where the sidebar
// eats 256px and the topbar is tightest relative to its controls.
//
// Oracle: no visible element in header or main may end past the right edge
// (deepest offender only), body must not scroll sideways, and every page
// must prove it rendered (measured > 20, main text present) so an empty or
// redirected page cannot pass vacuously. Screenshots are attached per
// role/width/page for eyeballing in the CI report.

const VIEWPORTS = [
  { name: "pc-1440", width: 1440, height: 900 },
  { name: "tablet-768", width: 768, height: 1024 },
  { name: "mobile-390", width: 390, height: 844 },
  { name: "mobile-360", width: 360, height: 800 },
];

const OWNER_PAGES = [
  "/dashboard",
  "/students",
  "/guardians",
  "/finance/dashboard",
  "/finance/invoices",
  "/admissions",
];
const TEACHER_PAGES = ["/teacher/attendance", "/dashboard"];
const BURSAR_PAGES = ["/finance/dashboard", "/finance/invoices"];

async function pastTheEdge(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    let measured = 0;
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("header *, main *"))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") continue;
      measured++;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      if (Array.from(el.children).some((c) => c.getBoundingClientRect().right > vw + 1)) continue;
      // Reachable-by-scroll content (wide tables in overflow-auto) is fine.
      let scrollable = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        const ox = getComputedStyle(p).overflowX;
        if (ox === "auto" || ox === "scroll") { scrollable = true; break; }
        if (ox === "hidden") break;
      }
      if (scrollable) continue;
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      const label = el.getAttribute("aria-label") ?? text;
      out.push(`<${el.tagName.toLowerCase()}> "${label}" ${Math.round(r.left)}..${Math.round(r.right)}px`);
    }
    return {
      vw,
      measured,
      bodyOverflow: document.body.scrollWidth - vw,
      mainText: (document.querySelector("main")?.textContent ?? "").trim().length,
      out: [...new Set(out)].slice(0, 8),
    };
  });
}

async function sweep(
  page: Page,
  role: string,
  paths: string[],
  attach: (name: string, body: Buffer) => Promise<void>,
  problems: string[],
) {
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const path of paths) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      // Wait for real content, not a spinner: main must carry text.
      await page.waitForFunction(
        () => (document.querySelector("main")?.textContent ?? "").trim().length > 40,
        undefined,
        { timeout: 120_000 },
      );
      await page.waitForTimeout(400);
      const r = await pastTheEdge(page);
      expect(r.measured, `${role} ${path} @${vp.name} measured nothing`).toBeGreaterThan(20);
      expect(r.mainText, `${role} ${path} @${vp.name} rendered no main text`).toBeGreaterThan(40);
      await attach(
        `${role}-${vp.name}-${path.replaceAll("/", "_")}.png`,
        await page.screenshot(),
      );
      if (r.out.length || r.bodyOverflow > 1) {
        problems.push(
          `${role} ${path} @${vp.name} (screen ${r.vw}px, bodyOverflow ${r.bodyOverflow}): ${r.out.join(" ~ ")}`,
        );
      }
    }
  }
}

test("device QA: PC/tablet/mobile fit for owner, teacher and bursar", async ({ browser }, testInfo) => {
  test.setTimeout(15 * 60 * 1000);
  const attach = async (name: string, body: Buffer) => {
    await testInfo.attach(name, { body, contentType: "image/png" });
  };
  const problems: string[] = [];

  const admin = await loginAsAdmin(browser);
  const structure = await setupAcademicStructure(admin.api);
  const student = await apiCreateStudent(admin.api, {
    admissionNumber: `QA-${uniqueSuffix()}`,
    firstName: "Oluwadamilareoluwa",
    lastName: "Chukwuemeka-Adebayorwale",
    dateOfBirth: "2014-05-12",
    gender: "FEMALE",
  });
  await apiCreateEnrollment(admin.api, {
    studentId: student.id,
    termId: structure.termId,
    classArmId: structure.arms[0]!.id,
  });

  await sweep(admin.page, "owner", OWNER_PAGES, attach, problems);

  // Teacher and bursar via seeded invitations (same route as
  // bursar-homework-lookup.spec.ts) — real role sessions, fictional school.
  for (const [role, pages] of [
    ["teacher", TEACHER_PAGES],
    ["bursar", BURSAR_PAGES],
  ] as const) {
    const email = `e2e-qa-${role}-${uniqueSuffix()}@school-kit.test`;
    const { rawToken } = await seedTeacherInvitation({
      schoolId: admin.schoolId,
      invitedByUserId: admin.ownerUserId,
      email,
      firstName: "Qa",
      lastName: role,
      roleKey: role,
    });
    const anon = await createApiContext();
    const accepted = await anon.post(`invitations/${rawToken}/accept`, {
      data: { firstName: "Qa", lastName: role, password: "Password1!", ndprConsent: true },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    await anon.dispose();
    const session = await loginAsTeacher(browser, email, "Password1!");
    await sweep(session.page, role, [...pages], attach, problems);
    await session.context.close();
  }

  await admin.context.close();
  await admin.api.dispose();

  expect(problems, problems.join("\n")).toEqual([]);
});
