import { expect, test } from "@playwright/test";

import { setupAcademicStructure } from "../fixtures/academic.js";
import { apiCreateTerm, apiSetCurrentTerm } from "../fixtures/api.js";
import {
  apiCreateEnrollment, apiCreateFeeCategory, apiCreateFeeItem,
  apiCreateStudent, apiListInvoices, setupFinanceScaffold,
} from "../fixtures/finance.js";
import { loginAsAdmin } from "../fixtures/session.js";
import { uniqueSuffix } from "../fixtures/unique.js";
import { inviteAndAcceptTeacher } from "../fixtures/teacher.js";

const widths = [320, 360, 390, 430, 768, 1024, 1280, 1440];

test("finance workspace keeps student search and balances visible across themes", async ({ browser }, info) => {
  test.setTimeout(5 * 60_000);
  const { context, page, api } = await loginAsAdmin(browser);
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
        if (width === 390 || width === 1440) await screenshots("overview", theme, width);
      }
      for (const width of [390, 1440]) {
        await page.setViewportSize({ width, height: 950 });
        for (const [name, path, title] of routes) {
          await page.goto(path);
          await expect(page.getByRole("heading", { name: title, level: 1, exact: name !== "invoice" })).toBeVisible();
          if (name === "register") {
            await page.getByRole("tab", { name: "Invoice list" }).click();
            await expect(page.getByText(partial.firstName, { exact: false }).first()).toBeVisible();
          }
          if (name === "invoice") {
            await expect(page.getByText("Outstanding balance", { exact: true })).toBeVisible();
          }
          await screenshots(name, theme, width);
        }
      }
      await page.goto("/finance/dashboard");
      await expect(input).toBeVisible();
    }
  } finally {
    await context.close();
    await api.dispose();
  }
});

test("finance transaction detail slideover", async ({ browser }, info) => {
  const suffix = uniqueSuffix();
  const { context, page, api } = await loginAsAdmin(browser);
  try {
    const structure = await setupAcademicStructure(api);
    const classArmId = structure.arms[0]!.id;
    const scaffold = await setupFinanceScaffold(api, { ...structure, classArmId, suffix });
    const student = scaffold.students[0]!;
    // Wallet is off by default; matching a bank credit to a wallet now
    // refuses while off, so this journey turns it on first (owner/admin).
    expect((await api.patch("student-credit/config", { data: { enabled: true } })).ok()).toBe(true);
    const bankReference = `SLIDEOVER-${Date.now()}`;
    const recorded = await api.post("collection/inbound-credits", {
      data: { bankReference, amountKobo: 250000, narration: "Transfer from parent", payerName: "Parent", creditedAt: new Date().toISOString() },
    });
    expect(recorded.ok(), await recorded.text()).toBe(true);
    await page.goto("/finance/transactions");
    await expect(page.getByRole("heading", { name: "Transactions" })).toBeVisible({ timeout: 15000 });
    await page.getByRole("button", { name: "View inbound credit detail" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Transaction detail" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Bank credit")).toBeVisible();
    await expect(dialog.getByText(bankReference)).toBeVisible();
    await expect(dialog.getByLabel("Student")).toBeVisible();
    expect(page.url()).toContain("txn=INBOUND_CREDIT%3A");
    await page.screenshot({ path: info.outputPath("finance-transaction-detail-preview.png"), fullPage: true });
    await dialog.getByLabel("Student").fill(student.firstName);
    await dialog.getByRole("button", { name: new RegExp(student.firstName) }).first().click();
    await dialog.getByRole("button", { name: new RegExp(`Match to .*${student.firstName}`) }).click();
    await expect(dialog.getByText("Matched and granted to the student wallet.")).toBeVisible({ timeout: 15000 });
    await dialog.getByRole("button", { name: "Wallet top-up" }).click();
    await expect(dialog.getByText("Wallet top-up")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    await context.close();
  }
});

test("finance invoice adjustment maker-checker reversible", async ({ browser }, testInfo) => {
  const suffix = uniqueSuffix();
  const { context, page, api, schoolId, ownerUserId } = await loginAsAdmin(browser);
  try {
    const structure = await setupAcademicStructure(api);
    const classArmId = structure.arms[0]!.id;
    await setupFinanceScaffold(api, { ...structure, classArmId, suffix });
    await expect(await api.post("invoices/arm/generate", {
      data: { termId: structure.termId, classArmId },
    })).toBeOK();
    const listed = await apiListInvoices(api, { termId: structure.termId, classArmId });
    const invoice: any = listed.data.find((row: any) => row.totalDue > 10000);
    if (!invoice) throw new Error("an issued invoice to adjust");
    const originalDue: number = invoice.totalDue;

    await page.goto(`/finance/invoices/${invoice.id}`);
    await expect(page.getByRole("heading", { name: "Invoice adjustments" })).toBeVisible();
    await page.getByLabel("Adjustment amount").fill("100");
    await page.getByLabel("Adjustment reason").fill("Sibling discount for preview");
    await page.getByRole("button", { name: "Propose adjustment" }).click();
    await expect(page.getByText("Adjustment proposed. Another person must approve")).toBeVisible();
    await expect(page.getByText("Pending approval", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve adjustment" })).toHaveCount(0);

    const adjustments = await (await api.get(`invoices/${invoice.id}/adjustments`)).json();
    expect(adjustments).toHaveLength(1);
    const selfApprove = await api.post(`invoices/${invoice.id}/adjustments/${adjustments[0].id}/approve`, { data: {} });
    expect(selfApprove.status()).toBe(403);
    const unchanged = await (await api.get(`invoices/${invoice.id}`)).json();
    expect(unchanged.totalDue).toBe(originalDue);
    expect(unchanged.originalTotalDue).toBe(originalDue);
    expect(unchanged.hasPendingAdjustment).toBe(true);

    const checker = await inviteAndAcceptTeacher(browser, {
      schoolId,
      invitedByUserId: ownerUserId,
      firstName: "Checker",
      lastName: "Bursar",
      roleKey: "bursar",
    });
    try {
      await checker.page.goto(`/finance/invoices/${invoice.id}`);
      await expect(checker.page.getByRole("button", { name: "Approve adjustment" })).toBeVisible();
      await checker.page.getByRole("button", { name: "Approve adjustment" }).click();
      await expect(checker.page.getByText("Adjustment approved and applied")).toBeVisible();
      await expect(checker.page.getByText("Adjusted", { exact: true }).first()).toBeVisible();
      const adjusted = await (await api.get(`invoices/${invoice.id}`)).json();
      expect(adjusted.totalDue).toBe(originalDue - 10000);
      expect(adjusted.originalTotalDue).toBe(originalDue);
      expect(adjusted.hasApprovedAdjustment).toBe(true);
      await checker.page.getByRole("heading", { name: "Invoice adjustments" }).scrollIntoViewIfNeeded();
      await page.goto(`/finance/invoices/${invoice.id}`);
      await expect(page.getByRole("region", { name: "Invoice balance" })).toBeVisible();
      await expect(page.getByText("Outstanding balance", { exact: true })).toBeVisible();
      await expect(page.getByRole("complementary", { name: "Invoice summary and actions" })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("finance-invoice-detail-preview.png"), fullPage: true });
      await checker.page.screenshot({ path: testInfo.outputPath("finance-invoice-adjustment-preview.png"), fullPage: true });

      await checker.page.getByLabel("Reversal reason").fill("Discount entered in error");
      await checker.page.getByRole("button", { name: "Reverse adjustment" }).click();
      await expect(checker.page.getByText("Adjustment reversed. The original amount due is restored.")).toBeVisible();
      await expect(checker.page.getByText("Reversed", { exact: true })).toBeVisible();
      const restored = await (await api.get(`invoices/${invoice.id}`)).json();
      expect(restored.totalDue).toBe(originalDue);
      expect(restored.hasApprovedAdjustment).toBe(false);
      // Owner/admin direct discount: no external approval, password + are-you-sure.
      await page.goto(`/finance/invoices/${invoice.id}`);
      await page.getByLabel("Discount amount").fill("50");
      await page.getByLabel("Discount reason").fill("Owner goodwill discount");
      await page.getByRole("button", { name: "Review discount" }).click();
      await expect(page.getByText(/Are you sure/)).toBeVisible();
      await page.getByLabel("Confirm your password").fill("Password1!");
      await page.getByLabel("I understand this applies immediately").check();
      await page.getByRole("heading", { name: "Invoice adjustments" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath("finance-invoice-discount-preview.png"), fullPage: true });
      await page.getByRole("button", { name: "Apply discount now" }).click();
      await expect(page.getByText("Discount applied. The amount due has been reduced.")).toBeVisible();
      await expect(page.getByText("Direct discount", { exact: true })).toBeVisible();
      const discounted = await (await api.get(`invoices/${invoice.id}`)).json();
      expect(discounted.totalDue).toBe(originalDue - 5000);
      expect(discounted.originalTotalDue).toBe(originalDue);
      await page.getByLabel("Reversal reason").fill("Discount entered in error");
      await page.getByLabel("Your password to reverse").fill("Password1!");
      await page.getByRole("button", { name: "Reverse adjustment" }).click();
      await expect(page.getByText("Adjustment reversed. The original amount due is restored.")).toBeVisible();
      const restoredAgain = await (await api.get(`invoices/${invoice.id}`)).json();
      expect(restoredAgain.totalDue).toBe(originalDue);
    } finally {
      await checker.context.close();
    }
  } finally {
    await context.close();
  }
});
