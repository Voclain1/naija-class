import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { withTenant } from "@school-kit/db";
import { createPortalGuardian, PORTAL_BASE_URL } from "../fixtures/guardian.js";
import { loginAsAdmin, setupAcademicStructure, uniqueSuffix } from "../fixtures/index.js";

async function expectPdf(page: Page) {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download receipt PDF" }).click();
  const file = await (await download).path();
  expect((await readFile(file)).subarray(0, 5).toString()).toBe("%PDF-");
}

test("guardian and public payers submit, receive verified allocations and download PDFs", async ({ browser }, info) => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid");
  expect(["localhost", "127.0.0.1", "[::1]"]).toContain(database.hostname);
  const admin = await loginAsAdmin(browser);
  const parentContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const publicContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const suffix = uniqueSuffix();
    const academic = await setupAcademicStructure(admin.api);
    const guardian = await createPortalGuardian(admin.api, { suffix, schoolId: admin.schoolId });
    const invoice = await withTenant(admin.schoolId, async (db) => {
      await db.school.update({
        where: { id: admin.schoolId },
        data: {
          name: "Virgo Fidelis Montessori School — fictional fixture",
          featureSwitches: { "direct-bank-transfer": true },
          directBankTransferEnabled: true,
          bankName: "Fixture Bank",
          bankAccountName: "Virgo Fidelis Montessori School Fixture Account",
          bankAccountNumber: "0001234567",
        },
      });
      return db.invoice.create({
        data: {
          schoolId: admin.schoolId, studentId: guardian.studentId, academicYearId: academic.academicYearId,
          termId: academic.termId, status: "ISSUED", items: [], totalAmount: 3000000, totalDue: 3000000,
          totalDiscount: 0, totalPaid: 0, issuedAt: new Date(), issuedBy: admin.ownerUserId,
        },
      });
    });
    const plan = await admin.api.post("payment-plans", { data: {
      invoiceId: invoice.id, name: "Fictional instalment plan",
      installments: [
        { amount: 1500000, dueDate: "2027-03-01" },
        { amount: 1500000, dueDate: "2027-04-01" },
      ],
    } });
    expect(plan.ok(), await plan.text()).toBe(true);
    const parent = await parentContext.newPage();
    await parent.goto(PORTAL_BASE_URL + "/login");
    await parent.getByLabel("Email").fill(guardian.email);
    await parent.getByLabel("Password", { exact: true }).fill(guardian.password);
    await parent.getByRole("button", { name: "Log in" }).click();
    await expect(parent.getByRole("heading", { name: "Your children" })).toBeVisible();
    await parent.goto(PORTAL_BASE_URL + "/students/" + guardian.studentId);
    await parent.getByRole("button", { name: /Direct bank transfer · Instalment 1/ }).click();
    const checkout = parent.getByRole("region", { name: "Direct bank transfer checkout" });
    await expect(checkout.getByText("0001234567")).toBeVisible();
    const yesterday = new Date(Date.now() - 86_400_000);
    const creditTime = new Date(yesterday.getTime() - yesterday.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    await checkout.getByLabel("Amount transferred (₦)").fill("12500.50");
    await checkout.getByLabel("Payer account name").fill("Fictional Parent");
    await checkout.getByLabel(/Transfer date and time/).fill(creditTime);
    await checkout.getByRole("button", { name: "I’ve made the transfer" }).click();
    await expect(checkout.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();

    const paymentCount = () => withTenant(admin.schoolId, (db) => db.payment.count({ where: { invoiceId: invoice.id } }));
    expect(await paymentCount()).toBe(0);
    await admin.page.goto("/staff/finance/bank-transfers");
    await admin.page.getByRole("button", { name: /Chidinma Adeleke/ }).click();
    await admin.page.getByLabel("Actual credited amount (₦)").fill("12500.50");
    await admin.page.getByLabel("Bank transaction ID").fill("FICTIONAL-TRANSFER-" + suffix);
    await admin.page.getByLabel(/Bank credit date and time/).fill(creditTime);
    await admin.page.getByLabel(/independently verified/).check();
    await admin.page.getByRole("button", { name: "Confirm and record payment" }).click();
    await expect(admin.page.getByRole("heading", { name: "Decision history" })).toBeVisible();

    await parent.reload();
    await expect(parent.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
    const ledger = await withTenant(admin.schoolId, async (db) => ({
      invoice: await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } }),
      payment: await db.payment.findFirstOrThrow({ where: { invoiceId: invoice.id } }),
      claim: await db.bankTransferClaim.findFirstOrThrow({ where: { invoiceId: invoice.id } }),
    }));
    expect(await paymentCount()).toBe(1);
    expect(ledger.invoice.totalPaid).toBe(1250050);
    expect(ledger.payment).toMatchObject({ amount: 1250050, allocatedKobo: 1250050, status: "SUCCESS" });
    expect(ledger.claim).toMatchObject({ status: "APPROVED", paymentId: ledger.payment.id });

    // The hosted stack has no production PDF-storage credentials. Seed the
    // issued receipt number when storage is unavailable, then download the
    // actual PDF generated by each authenticated backend receipt endpoint.
    async function ensureFixtureReceipt(paymentId: string, label: string) {
      await withTenant(admin.schoolId, async (db) => {
        await db.payment.updateMany({ where: { id: paymentId, receiptNumber: null }, data: { receiptNumber: `RCP/FIXTURE/${label}/${suffix}` } });
      });
    }
    await ensureFixtureReceipt(ledger.payment.id, "GUARDIAN");
    await parent.reload();
    await expectPdf(parent);

    await admin.page.goto("/staff/finance/invoices/" + invoice.id);
    const links = admin.page.getByRole("region", { name: "Public payment links" });
    await links.getByRole("button", { name: "Generate public payment link" }).click();
    const urlField = links.getByLabel("New public payment link");
    await expect(urlField).toHaveValue(/\/pay\//);
    const wholeUrl = await urlField.inputValue();
    await expect(links.getByRole("link", { name: "Share by email" })).toHaveAttribute("href", /^mailto:/);
    await expect(links.getByRole("link", { name: "Share on WhatsApp" })).toHaveAttribute("href", /^https:\/\/wa\.me/);

    const anonymous = await publicContext.newPage();
    await anonymous.goto(wholeUrl);
    await expect(anonymous.getByRole("heading", { name: "School payment" })).toBeVisible();
    await expect(anonymous.getByText("Chidinma A.")).toBeVisible();
    await anonymous.getByRole("button", { name: "Direct bank transfer · Whole invoice" }).click();
    await expect(anonymous.getByText("0001234567")).toBeVisible();
    expect(await anonymous.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await info.attach("public-checkout", { body: await anonymous.screenshot(), contentType: "image/png" });
    await anonymous.getByLabel("Amount transferred (₦)").fill("2500");
    await anonymous.getByLabel("Payer account name").fill("Fictional Public Payer");
    await anonymous.getByLabel(/Transfer date and time/).fill(creditTime);
    await anonymous.getByRole("button", { name: "I’ve made the transfer" }).click();
    await expect(anonymous.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();
    expect(await paymentCount()).toBe(1);

    await admin.page.goto("/staff/finance/bank-transfers");
    await admin.page.getByLabel("Status").selectOption("PENDING");
    await admin.page.getByRole("button", { name: /Chidinma Adeleke/ }).click();
    await expect(admin.page.getByText("Submitted through a public payment link.")).toBeVisible();
    await admin.page.getByLabel("Actual credited amount (₦)").fill("2500");
    await admin.page.getByLabel("Bank transaction ID").fill("FICTIONAL-PUBLIC-" + suffix);
    await admin.page.getByLabel(/Bank credit date and time/).fill(creditTime);
    await admin.page.getByLabel(/independently verified/).check();
    await admin.page.getByRole("button", { name: "Confirm and record payment" }).click();
    await expect(admin.page.getByRole("heading", { name: "Decision history" })).toBeVisible();
    const publicPayment = await withTenant(admin.schoolId, (db) => db.payment.findFirstOrThrow({
      where: { invoiceId: invoice.id, reference: "FICTIONAL-PUBLIC-" + suffix },
    }));
    await ensureFixtureReceipt(publicPayment.id, "PUBLIC");
    await anonymous.reload();
    await expect(anonymous.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
    await expectPdf(anonymous);
    expect(await paymentCount()).toBe(2);

    await admin.page.goto("/staff/finance/invoices/" + invoice.id);
    await links.getByLabel("Payment target").selectOption({ label: "Instalment 2" });
    await links.getByRole("button", { name: "Generate public payment link" }).click();
    await expect(urlField).toHaveValue(/\/pay\//);
    const partUrl = await urlField.inputValue();
    await anonymous.goto(partUrl);
    await expect(anonymous.getByRole("button", { name: /Direct bank transfer · Instalment 2/ })).toBeVisible();
    await expect(anonymous.getByRole("button", { name: "Direct bank transfer · Whole invoice" })).toHaveCount(0);

    const partRow = links.getByRole("listitem").filter({ hasText: "Instalment 2" });
    await partRow.getByRole("button", { name: "Revoke link" }).click();
    await partRow.getByRole("button", { name: "Confirm revoke" }).click();
    await expect(partRow).toContainText("revoked");
    await anonymous.reload();
    await expect(anonymous.getByRole("alert").filter({ hasText: "This payment link has expired or been revoked" })).toBeVisible();

    await withTenant(admin.schoolId, async (db) => {
      await db.publicPaymentLink.updateMany({ where: { invoiceId: invoice.id, installmentId: null }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    });
    await anonymous.goto(wholeUrl);
    await expect(anonymous.getByRole("alert").filter({ hasText: "This payment link has expired or been revoked" })).toBeVisible();
    await admin.page.reload();
    await expect(links.getByRole("listitem").filter({ hasText: "Whole invoice" })).toContainText("expired");
  } finally {
    await publicContext.close();
    await parentContext.close();
    await admin.context.close();
    await admin.api.dispose();
  }
});
