import { mkdir, writeFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { expectFinanceBounds } from "../fixtures/finance-boundaries.js";
import { setupAcademicStructure } from "../fixtures/academic.js";
import { apiCreateTerm, apiSetCurrentTerm } from "../fixtures/api.js";
import {
  apiCreateEnrollment, apiCreateFeeCategory, apiCreateFeeItem,
  apiCreateStudent, apiListInvoices, setupFinanceScaffold,
} from "../fixtures/finance.js";
import { loginAsAdmin } from "../fixtures/session.js";
import { uniqueSuffix } from "../fixtures/unique.js";

const widths = [320, 360, 375, 390, 412, 430, 768, 1024, 1280, 1440];

test("finance workspace keeps student search and balances visible across themes", async ({ browser }, info) => {
  test.setTimeout(5 * 60_000);
  const { context, page, api } = await loginAsAdmin(browser);
  const audit: Array<{ screen: string; theme: string; width: number }> = [];
  try {
    const structure = await setupAcademicStructure(api);
    const classArmId = structure.arms[0]!.id;
    const suffix = uniqueSuffix();
    const { students, feeItemAmount } = await setupFinanceScaffold(api, { ...structure, classArmId, suffix });
    const [paid, partial, unpaid] = students;
    if (!paid || !partial || !unpaid) throw new Error("Expected three fictional students");
    const noInvoice = `NO-INVOICE-${suffix}`;
    await apiCreateStudent(api, { admissionNumber: noInvoice, firstName: "Zainab", lastName: "Danjuma",
      dateOfBirth: "2012-05-14T00:00:00.000Z", gender: "FEMALE" });

    const generate = async (termId: string) => {
      await expect(await api.post("invoices/arm/generate", { data: { termId, classArmId } })).toBeOK();
      return (await apiListInvoices(api, { termId, classArmId })).data;
    };
    const pay = async (invoiceId: unknown, amount: number) => {
      expect(typeof invoiceId).toBe("string");
      await expect(await api.post("payments/manual", { data: {
        invoiceId, amount, method: "CASH", paidAt: new Date().toISOString(),
      } })).toBeOK();
    };
    const prior = await generate(structure.termId);
    await pay(prior.find((row) => row.studentId === paid.id)?.id, feeItemAmount);
    const term = await apiCreateTerm(api, structure.academicYearId, {
      sequence: 2, name: "Second Term", startDate: "2026-01-05T00:00:00.000Z", endDate: "2026-04-03T00:00:00.000Z",
    });
    await apiSetCurrentTerm(api, term.id);
    for (const student of students) await apiCreateEnrollment(api, { studentId: student.id, termId: term.id, classArmId });
    const category = await apiCreateFeeCategory(api, { name: `Second term tuition ${suffix}` });
    await apiCreateFeeItem(api, { categoryId: category.id, name: "Term tuition", amount: feeItemAmount,
      classLevelId: structure.classLevelId, academicYearId: structure.academicYearId, termId: term.id });
    const current = await generate(term.id);
    await pay(current.find((row) => row.studentId === paid.id)?.id, feeItemAmount);
    const payableInvoice = current.find((row) => row.studentId === partial.id)?.id;
    await pay(payableInvoice, feeItemAmount / 2);

    await page.goto("/finance/dashboard");
    const search = page.getByRole("region", { name: "Student invoice search" });
    const input = search.getByRole("searchbox");
    await input.fill(paid.firstName);
    await expect(search.locator('[data-finance-balance="paid"]')).toHaveText("Paid");
    await expect(search.getByRole("heading", { name: "Earlier outstanding invoices" })).toHaveCount(0);
    await input.fill(noInvoice);
    await expect(search.getByText("No current-term invoice.")).toBeVisible();
    await input.fill(unpaid.admissionNumber);
    await expect(search.getByRole("heading", { name: "Earlier outstanding invoices" })).toBeVisible();
    await input.fill(partial.admissionNumber);
    await expect(search.getByText("Partially paid", { exact: true })).toBeVisible();
    await expect(search.getByRole("link", { name: "Record payment", exact: true }).first()).toBeVisible();
    const total = page.getByText("Outstanding balance", { exact: true }).first();
    await expect(total).toBeVisible();
    expect(await search.evaluate((element) => element.getBoundingClientRect().top)).toBeLessThan(
      await total.evaluate((element) => element.getBoundingClientRect().top),
    );

    const screenshots = async (name: string, theme: string, width: number) => {
      await page.screenshot({ path: info.outputPath(`finance-${name}-${theme}-${width}-preview.png`), fullPage: true });
    };
    const trajectory = page.getByRole("heading", { name: "Revenue trajectory", exact: true }).locator("..");
    const collections = page.getByRole("heading", { name: "Collection by class level", exact: true }).locator("../..");
    const plot = trajectory.getByRole("img", { name: /Revenue trajectory/ });
    const nav = page.getByRole("navigation", { name: "Finance sections" });
    const routes = [
      ["register", "/finance/invoices", "Invoices"], ["invoice", `/finance/invoices/${payableInvoice}`, partial.firstName],
      ["debtors", "/finance/debtors", "Debtor list"], ["verification", "/finance/bank-transfers", "Payment verification"],
      ["record", "/finance/payments/record", "Record payment"], ["fees", "/finance/fees", "Fees"],
      ["charges", "/finance/charges", "Charges"], ["discounts", "/finance/discounts", "Discount rules"],
      ["reminders", "/finance/reminders", "Follow up with the right families."], ["expenses", "/finance/expenses", "Expenses"],
      ["payroll", "/finance/payroll", "Payroll"], ["settings", "/settings/finance/payments", "Payment settings"],
    ] as const;
    for (const theme of ["light", "dark"]) {
      await page.evaluate((mode) => localStorage.setItem("theme", mode), theme);
      await page.reload();
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`));
      await input.fill(partial.admissionNumber);
      await expect(search.getByText("Partially paid", { exact: true })).toBeVisible();
      await expect(plot).toBeVisible();
      await expect(collections.getByRole("progressbar").first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      for (const width of widths) {
        await page.setViewportSize({ width, height: 950 });
        await expect(search).toBeVisible();
        await expect(search.locator('[data-finance-balance="outstanding"]').first()).toBeVisible();
        const bounds = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          navFits: Array.from(document.querySelectorAll('nav[aria-label="Finance sections"] a')).every((link) => {
            const rect = link.getBoundingClientRect();
            return rect.left >= -1 && rect.right <= innerWidth + 1 && link.scrollWidth <= link.clientWidth + 1;
          }),
        }));
        expect(bounds, `${theme}/${width}`).toEqual({ overflow: false, navFits: true });
        await expectFinanceBounds(nav, `${theme}/${width} rounded navigation`);
        await expectFinanceBounds(search, `${theme}/${width} populated search`);
        await expectFinanceBounds(trajectory, `${theme}/${width} trajectory plot`);
        await plot.hover();
        await expect(trajectory.getByRole("tooltip")).toBeVisible();
        await expect(trajectory.getByText("Invoiced", { exact: true })).toBeVisible();
        await expect(trajectory.getByText("Collected", { exact: true })).toBeVisible();
        await expectFinanceBounds(trajectory, `${theme}/${width} chart, legend, axis labels and tooltip`);
        await expectFinanceBounds(collections, `${theme}/${width} populated class collection`);
        audit.push({ screen: "populated overview", theme, width });
        if ([320, 390, 430, 1440].includes(width)) await screenshots("overview", theme, width);
      }
      await page.setViewportSize({ width: 320, height: 750 });
      const more = nav.getByRole("button", { name: "More finance" });
      await more.focus();
      await page.keyboard.press("Enter");
      const menu = page.getByRole("menu");
      await expect(menu.getByRole("menuitem", { name: "Expenses" })).toBeVisible();
      await expectFinanceBounds(menu, `${theme}/320 expanded More finance`);
      await screenshots("finance-menu", theme, 320);
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
      for (const [name, path, title] of routes) {
        await page.goto(path);
        const heading = page.getByRole("heading", { name: title, level: 1, exact: name !== "invoice" });
        await expect(heading).toBeVisible();
        if (name === "register") {
          await page.getByRole("tab", { name: "Invoice list" }).click();
          await expect(page.getByText(partial.firstName, { exact: false }).first()).toBeVisible();
        }
        if (name === "invoice") {
          await expect(page.getByText("Outstanding balance", { exact: true })).toBeVisible();
        }
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        for (const width of widths) {
          await page.setViewportSize({ width, height: 950 });
          await expectFinanceBounds(heading, `${name}/${theme}/${width} heading`);
          if (name !== "settings") await expectFinanceBounds(nav, `${name}/${theme}/${width} finance navigation`);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1),
            `${name}/${theme}/${width} document bounds`).toBe(true);
          if (name === "register" || name === "debtors") {
            const tableRegion = page.getByRole("region", { name: name === "register" ? "Invoice register table" : "Outstanding invoices table" });
            await expect(tableRegion).toBeVisible();
            await expect(tableRegion).toHaveAttribute("tabindex", "0");
            const action = name === "register" ? tableRegion.getByRole("link", { name: "View", exact: true }).first()
              : tableRegion.getByRole("button", { name: /balance on WhatsApp/ }).first();
            await action.scrollIntoViewIfNeeded();
            await expectFinanceBounds(action, `${name}/${theme}/${width} reachable row action`);
          }
          if (name === "invoice") {
            await expectFinanceBounds(page.getByRole("navigation", { name: "Invoice actions" }), "invoice primary actions");
            await expectFinanceBounds(page.getByRole("navigation", { name: "Invoice sections" }), "invoice sections");
            if (width === 390) {
              await page.getByRole("link", { name: "Payment history" }).click();
              await expect(page.locator("#payment-history")).toBeVisible();
              await page.getByRole("link", { name: "Record this payment" }).click();
              await expect(page.locator("#record-payment")).toBeVisible();
            }
          }
          if (name === "invoice") {
            await expectFinanceBounds(page.getByRole("button", { name: "Refresh", exact: true }).first(), "invoice link refresh");
            await expectFinanceBounds(page.getByRole("link", { name: "Review bank transfer submissions" }), "invoice transfer review");
          }
          if (name === "reminders") await expectFinanceBounds(page.getByLabel("Schedule for later", { exact: false }), "reminder schedule");
          audit.push({ screen: name, theme, width });
          if (width === 390 || width === 1440) await screenshots(name, theme, width);
        }
      }
      await page.goto("/finance/dashboard");
      await expect(input).toBeVisible();
    }
  } finally {
    await mkdir(info.outputDir, { recursive: true });
    await writeFile(info.outputPath("finance-layout-audit.json"), JSON.stringify(audit, null, 2));
    await context.close();
    await api.dispose();
  }
});
