import { readFile } from "node:fs/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { withTenant } from "@school-kit/db";
import { createPortalGuardian, PORTAL_BASE_URL, type PortalGuardian } from "../fixtures/guardian.js";
import { apiCreateEnrollment, apiCreateFeeCategory, apiCreateFeeItem } from "../fixtures/finance.js";
import { loginAsAdmin, setupAcademicStructure, uniqueSuffix } from "../fixtures/index.js";

async function expectPdf(page: Page) {
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download receipt PDF" }).click();
  const file = await (await download).path();
  if (!file) throw new Error("Receipt download did not produce a file.");
  expect((await readFile(file)).subarray(0, 5).toString()).toBe("%PDF-");
}

async function setupTransferInvoice(browser: Browser) {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid");
  expect(["localhost", "127.0.0.1", "[::1]"]).toContain(database.hostname);
  const admin = await loginAsAdmin(browser);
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
    return { admin, suffix, guardian, invoice };
  } catch (error) {
    await admin.context.close();
    await admin.api.dispose();
    throw error;
  }
}

async function signInGuardian(parent: Page, guardian: PortalGuardian) {
  await parent.goto(PORTAL_BASE_URL + "/login");
  await parent.getByLabel("Email").fill(guardian.email);
  await parent.getByLabel("Password", { exact: true }).fill(guardian.password);
  await parent.getByRole("button", { name: "Log in" }).click();
  await expect(parent.getByRole("heading", { name: "Your children" })).toBeVisible();
}

async function ensureFixtureReceipt(schoolId: string, paymentId: string, label: string) {
  // CI has no private receipt storage. Seed issued receipt metadata when
  // needed; the PDF endpoint generates its bytes from the real ledger.
  await withTenant(schoolId, async (db) => {
    await db.payment.updateMany({
      where: { id: paymentId, receiptNumber: null },
      data: {
        receiptNumber: `RCP/FIXTURE/${label}/${paymentId}`,
        receiptUrl: `receipts/${schoolId}/${paymentId}.html`,
      },
    });
  });
}

test("guardian and public payers submit, receive verified allocations and download PDFs", async ({ browser }, info) => {
  const { admin, suffix, guardian, invoice } = await setupTransferInvoice(browser);
  const parentContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const publicContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const plan = await admin.api.post("payment-plans", { data: {
      invoiceId: invoice.id, name: "Fictional instalment plan",
      installments: [
        { amount: 1500000, dueDate: "2027-03-01" },
        { amount: 1500000, dueDate: "2027-04-01" },
      ],
    } });
    expect(plan.ok(), await plan.text()).toBe(true);
    const parent = await parentContext.newPage();
    await signInGuardian(parent, guardian);
    await parent.goto(PORTAL_BASE_URL + "/students/" + guardian.studentId);
    await parent.getByRole("button", { name: "Pay ₦15,000.00" }).first().click({ timeout: 15000 });
    await parent.getByRole("region", { name: "Payment methods" })
      .getByRole("button", { name: "Direct bank transfer", exact: true }).click();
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

    await ensureFixtureReceipt(admin.schoolId, ledger.payment.id, "GUARDIAN");
    await parent.reload();
    await expectPdf(parent);

    await admin.page.goto("/staff/finance/invoices/" + invoice.id);
    const links = admin.page.getByRole("region", { name: "SchoolKit payment links" });
    await links.getByRole("button", { name: "Create SchoolKit payment link" }).click();
    const urlField = links.getByLabel("New SchoolKit payment link");
    await expect(urlField).toHaveValue(/\/pay\//);
    const wholeUrl = await urlField.inputValue();
    await expect(links.getByRole("link", { name: "Share by email" })).toHaveAttribute("href", /^mailto:/);
    await expect(links.getByRole("link", { name: "Share on WhatsApp" })).toHaveAttribute("href", /^https:\/\/wa\.me/);

    const anonymous = await publicContext.newPage();
    await anonymous.goto(wholeUrl);
    await expect(anonymous.getByText("School payment", { exact: true })).toBeVisible();
    await expect(anonymous.getByText("Chidinma A.")).toBeVisible();
    await anonymous.getByRole("button", { name: /Direct bank transfer/ }).click();
    await anonymous.getByRole("button", { name: "Continue with bank transfer" }).click();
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
    await ensureFixtureReceipt(admin.schoolId, publicPayment.id, "PUBLIC");
    await anonymous.reload();
    await expect(anonymous.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
    await expectPdf(anonymous);
    expect(await paymentCount()).toBe(2);

    await admin.page.goto("/staff/finance/invoices/" + invoice.id);
    await links.getByLabel("Payment target").selectOption({ label: "Instalment 2" });
    await links.getByRole("button", { name: "Create a new link" }).click();
    await expect(urlField).toHaveValue(/\/pay\//);
    const partUrl = await urlField.inputValue();
    await anonymous.goto(partUrl);
    await expect(anonymous.getByRole("button", { name: /Direct bank transfer/ })).toBeVisible();
    await expect(anonymous.getByRole("radio", { name: /Whole invoice/ })).toHaveCount(0);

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

test("approved whole-invoice guardian claim downloads a PDF only for the linked guardian", async ({ browser }) => {
  const { admin, guardian, invoice } = await setupTransferInvoice(browser);
  const parentContext = await browser.newContext();
  const otherContext = await browser.newContext();
  try {
    const parent = await parentContext.newPage();
    await signInGuardian(parent, guardian);
    const studentUrl = PORTAL_BASE_URL + "/students/" + guardian.studentId;
    const receiptUrl = (id: string) => PORTAL_BASE_URL + "/api/portal/students/" + guardian.studentId + "/payments/" + id + "/receipt.pdf";
    await parent.goto(studentUrl);
    const yesterday = new Date(Date.now() - 86_400_000);
    const creditTime = new Date(yesterday.getTime() - yesterday.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    async function fillClaim() {
      await parent.getByLabel("Amount transferred (₦)").fill("30000");
      await parent.getByLabel("Payer account name").fill("Fictional Parent");
      await parent.getByLabel(/Transfer date and time/).fill(creditTime);
      await parent.getByRole("button", { name: "I’ve made the transfer" }).click();
      await expect(parent.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();
      await expect(parent.getByRole("button", { name: "Download receipt PDF" })).toHaveCount(0);
    }
    await parent.getByRole("button", { name: /Pay full balance/ }).click({ timeout: 15000 });
    await parent.getByRole("region", { name: "Payment methods" })
      .getByRole("button", { name: "Direct bank transfer", exact: true }).click();
    await fillClaim();
    const pending = await withTenant(admin.schoolId, (db) => db.bankTransferClaim.findFirstOrThrow({
      where: { invoiceId: invoice.id },
    }));
    expect(pending.paymentId).toBeNull();
    await expect(parent.getByText(/A bank transfer is awaiting school confirmation/)).toBeVisible();
    await admin.page.goto("/staff/finance/invoices/" + invoice.id);
    await expect(admin.page.getByRole("link", { name: /bank transfer awaiting verification/ })).toBeVisible();
    await admin.page.goto("/staff/dashboard?termId=" + invoice.termId);
    await expect(admin.page.getByRole("link", { name: /bank transfer awaiting verification/ })).toBeVisible();
    await admin.page.goto("/staff/finance/dashboard");
    await expect(admin.page.getByRole("link", { name: /bank transfer awaiting verification/ }).first()).toBeVisible();
    const search = admin.page.getByRole("region", { name: "Student invoice search" });
    await search.getByLabel("Student name or admission number").fill("Chidinma");
    await expect(search.getByRole("heading", { name: "Chidinma Adeleke" })).toBeVisible();
    await expect(search.getByRole("link", { name: /First Term/ })).toHaveAttribute("href", new RegExp(invoice.id));
    expect((await parent.request.get(receiptUrl(pending.id))).status()).toBe(404);

    await admin.page.goto("/staff/finance/bank-transfers");
    await admin.page.getByRole("button", { name: /Chidinma Adeleke/ }).click();
    await admin.page.getByRole("button", { name: "Reject claim" }).click();
    await admin.page.locator('select[name="reason"]').selectOption("NOT_RECEIVED", { timeout: 15000 });
    await admin.page.getByRole("button", { name: "Reject transfer submission" }).click();
    await expect(admin.page.getByRole("heading", { name: "Decision history" })).toBeVisible();
    await parent.reload();
    await expect(parent.getByRole("heading", { name: "Transfer submission rejected" })).toBeVisible();
    await expect(parent.getByRole("button", { name: "Download receipt PDF" })).toHaveCount(0);
    expect((await parent.request.get(receiptUrl(pending.id))).status()).toBe(404);

    await parent.getByRole("button", { name: "Correct and resubmit" }).click();
    await fillClaim();
    await admin.page.goto("/staff/finance/bank-transfers");
    await admin.page.getByRole("button", { name: /Chidinma Adeleke/ }).click();
    await admin.page.getByLabel("Actual credited amount (₦)").fill("30000");
    await admin.page.getByLabel(/Bank credit date and time/).fill(creditTime);
    await admin.page.getByRole("button", { name: "Review statement matches" }).click();
    await expect(admin.page.getByText("No matching confirmed credits were found.")).toBeVisible();
    await expect(admin.page.getByLabel(/independently verified/)).not.toBeChecked();
    await admin.page.getByLabel(/independently verified/).check();
    await admin.page.getByRole("button", { name: "Confirm and record payment" }).click();
    await expect(admin.page.getByRole("heading", { name: "Decision history" })).toBeVisible();
    const payment = await withTenant(admin.schoolId, async (db) => {
      expect(await db.payment.count({ where: { invoiceId: invoice.id } })).toBe(1);
      expect(await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).toMatchObject({ status: "PAID", totalPaid: 3000000 });
      return db.payment.findFirstOrThrow({ where: { invoiceId: invoice.id } });
    });
    expect(payment).toMatchObject({ status: "SUCCESS", installmentId: null, allocatedKobo: 3000000 });
    await ensureFixtureReceipt(admin.schoolId, payment.id, "WHOLE");
    await parent.reload();
    await expect(parent.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
    await expectPdf(parent);

    const url = receiptUrl(payment.id);
    expect((await otherContext.request.get(url)).status()).toBe(401);
    const otherGuardian = await createPortalGuardian(admin.api, { suffix: uniqueSuffix(), schoolId: admin.schoolId });
    await admin.page.goto("/staff/finance/dashboard");
    const balances = admin.page.getByRole("region", { name: "Student invoice search" });
    await balances.getByLabel("Student name or admission number").fill("Chidinma");
    await expect(balances.getByText("No open invoice").first()).toBeVisible();
    await expect(balances.getByRole("link", { name: /First Term/ })).toHaveAttribute("href", new RegExp(invoice.id));
    const stranger = await otherContext.newPage();
    await signInGuardian(stranger, otherGuardian);
    expect((await stranger.request.get(url)).status()).toBe(404);
  } finally {
    await otherContext.close();
    await parentContext.close();
    await admin.context.close();
    await admin.api.dispose();
  }
});

test("guardian sees only the latest issued replacement and an old public checkout stays closed", async ({ browser }) => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid");
  expect(["localhost", "127.0.0.1", "[::1]"]).toContain(database.hostname);
  const admin = await loginAsAdmin(browser);
  const parentContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const publicContext = await browser.newContext();
  try {
    const suffix = uniqueSuffix();
    const academic = await setupAcademicStructure(admin.api, { arms: [{ name: "Replacement test", code: `r-${suffix}` }] });
    const classArmId = academic.arms[0]!.id;
    const guardian = await createPortalGuardian(admin.api, { suffix, schoolId: admin.schoolId });
    await apiCreateEnrollment(admin.api, { studentId: guardian.studentId, termId: academic.termId, classArmId });
    const category = await apiCreateFeeCategory(admin.api, { name: `Replacement fees ${suffix}` });
    const tuition = await apiCreateFeeItem(admin.api, {
      categoryId: category.id, name: "Original tuition", amount: 3_000_000, classLevelId: academic.classLevelId,
      termId: academic.termId, academicYearId: academic.academicYearId,
    });
    await withTenant(admin.schoolId, (db) => db.school.update({
      where: { id: admin.schoolId },
      data: { featureSwitches: { "direct-bank-transfer": true }, directBankTransferEnabled: true,
        bankName: "Fixture Bank", bankAccountName: "Fictional School", bankAccountNumber: "0001234567" },
    }));
    const issued = await admin.api.post("invoices/arm/generate", { data: { termId: academic.termId, classArmId } });
    expect(issued.ok(), await issued.text()).toBe(true);
    const { invoices: [original] } = (await issued.json()) as { invoices: Array<{ id: string }> };
    expect(original).toBeDefined();

    const parent = await parentContext.newPage();
    await signInGuardian(parent, guardian);
    await parent.goto(`${PORTAL_BASE_URL}/students/${guardian.studentId}`);
    await expect(parent.getByText(/Original tuition/)).toBeVisible();

    await admin.page.goto(`/staff/finance/invoices/${original!.id}`);
    const links = admin.page.getByRole("region", { name: "SchoolKit payment links" });
    await links.getByRole("button", { name: "Create SchoolKit payment link" }).click();
    const field = links.getByLabel("New SchoolKit payment link");
    await expect(field).toHaveValue(/\/pay\//);
    const oldLink = await field.inputValue();

    expect((await admin.api.post(`invoices/${original!.id}/cancel`)).ok()).toBe(true);
    await parent.reload();
    await expect(parent.getByText("No invoices yet for this child.")).toBeVisible();
    const pdfPath = (invoiceId: string) => `${PORTAL_BASE_URL}/api/portal/students/${guardian.studentId}/invoices/${invoiceId}/invoice.pdf`;
    expect((await parent.request.get(pdfPath(original!.id))).status()).toBe(404);

    await withTenant(admin.schoolId, (db) => db.feeItem.update({
      where: { id: tuition.id }, data: { name: "Updated tuition", amount: 4_000_000 },
    }));
    const issueReplacement = async (id: string) => {
      const response = await admin.api.post(`invoices/${id}/regenerate`);
      expect(response.ok(), await response.text()).toBe(true);
      // The regenerate endpoint returns the nested RegenerateInvoiceResponseDto
      // (PR #605 phase 2): the replacement invoice lives under `invoice`,
      // with replacesInvoiceId / chargesCarried / previousPlan alongside.
      // The staff web client already unwraps it; this journey must too, so
      // the downstream replacement.id accesses hit the real replacement.
      const body = (await response.json()) as {
        invoice: { id: string; status: string; totalDue: number };
        replacesInvoiceId: string;
        chargesCarried: { count: number; totalKobo: number };
        previousPlan: { hadPlan: boolean };
      };
      expect(body.replacesInvoiceId).toBe(id);
      return body.invoice;
    };
    const replacement = await issueReplacement(original!.id);
    expect(replacement).toMatchObject({ status: "ISSUED", totalDue: 4_000_000 });
    expect(replacement.id).not.toBe(original!.id);
    expect((await admin.api.post(`invoices/${replacement.id}/cancel`)).ok()).toBe(true);
    const latest = await issueReplacement(replacement.id);
    expect(latest.id).not.toBe(replacement.id);

    await parent.reload();
    await expect(parent.getByText(/Updated tuition/)).toHaveCount(1);
    await expect(parent.getByText(/Original tuition/)).toHaveCount(0);
    const pdf = await parent.request.get(pdfPath(latest.id));
    expect(pdf.ok(), await pdf.text()).toBe(true);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

    const anonymous = await publicContext.newPage();
    await anonymous.goto(oldLink);
    await expect(anonymous.getByText(/This invoice is closed and cannot be paid through this link/)).toBeVisible();
    await expect(anonymous.getByRole("button", { name: /Direct bank transfer|Pay online with Paystack/ })).toHaveCount(0);
  } finally {
    await Promise.all([parentContext.close(), publicContext.close(), admin.context.close(), admin.api.dispose()]);
  }
});
