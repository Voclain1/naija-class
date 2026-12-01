import { expect, test } from "@playwright/test";
import { withTenant } from "@school-kit/db";
import { createPortalGuardian, PORTAL_BASE_URL } from "../fixtures/guardian.js";
import { loginAsAdmin, setupAcademicStructure, uniqueSuffix } from "../fixtures/index.js";

test("guardian transfer claim posts one partial invoice allocation after school verification", async ({ browser }) => {
  const database = new URL(process.env.DATABASE_URL ?? "postgres://invalid");
  expect(["localhost", "127.0.0.1", "[::1]"]).toContain(database.hostname);
  const admin = await loginAsAdmin(browser);
  const parentContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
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
    const parent = await parentContext.newPage();
    await parent.goto(PORTAL_BASE_URL + "/login");
    await parent.getByLabel("Email").fill(guardian.email);
    await parent.getByLabel("Password", { exact: true }).fill(guardian.password);
    await parent.getByRole("button", { name: "Log in" }).click();
    await expect(parent.getByRole("heading", { name: "Your children" })).toBeVisible();
    await parent.goto(PORTAL_BASE_URL + "/students/" + guardian.studentId);
    await parent.getByRole("button", { name: "Direct bank transfer · Whole invoice" }).click();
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
  } finally {
    await parentContext.close();
    await admin.context.close();
    await admin.api.dispose();
  }
});
