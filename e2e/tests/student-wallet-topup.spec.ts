import { expect, test, type Page } from "@playwright/test";

// Parent wallet top-up (docs/modules/student-credit.md), mocked API with
// fictional data: portal any-amount form + preference emphasis, wallet-off
// guard rendering, and bursary top-up visibility. Ledger maths and the
// verified-success grant are covered by the API specs.

const web = "http://localhost:3001";
const portal = "http://localhost:3002";
const studentA = "10000000-0000-4000-8000-0000000000a1";
const invoiceId = "10000000-0000-4000-8000-0000000000c3";
const paymentId = "10000000-0000-4000-8000-0000000000d4";
const schoolId = "10000000-0000-4000-8000-0000000000e5";
const now = "2026-12-20T10:00:00.000Z";

interface WalletState {
  enabled: boolean;
  topUpAvailable: boolean;
  balanceKobo: number;
  paymentPreference: string;
  entries: Record<string, unknown>[];
}

async function parent(page: Page, state: WalletState) {
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  await page.context().addCookies([{ name: "sk_portal_session", value: "fixture-only", url: portal }]);
  await page.route("https://checkout.paystack.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Paystack fixture checkout</h1>" }));
  await page.route("**/api/portal/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/portal/students/${studentA}`) return route.fulfill({ json: {
      id: studentA, firstName: "Ada", lastName: "Fixture", admissionNumber: "VF-001",
      currentEnrollment: null,
    } });
    if (path === "/api/portal/school") return route.fulfill({ json: { name: "Fixture School", logoUrl: null, phone: null } });
    if (path === "/api/portal/me/consent") return route.fulfill({ json: { current: true } });
    if (path === `/api/portal/students/${studentA}/wallet/top-up`) {
      const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
      requests.push({ path, body });
      return route.fulfill({ json: {
        authorizationUrl: "https://checkout.paystack.com/fixture-topup",
        reference: `PSK-${schoolId}-${paymentId}`,
        paymentId,
      } });
    }
    if (path === `/api/portal/students/${studentA}/invoices`) return route.fulfill({ json: {
      data: [{
        id: invoiceId, studentId: studentA,
        term: { id: studentA, name: "Second Term", sequence: 2 },
        supplementary: false, totalAmount: 12_000_000, totalDiscount: 0,
        totalDue: 12_000_000, totalPaid: 8_000_000, status: "PARTIALLY_PAID",
        items: [], dueDate: null, issuedAt: now, createdAt: now, updatedAt: now,
      }],
      ...(state.entries.length ? {
        creditBalanceKobo: state.balanceKobo,
        creditEntries: state.entries,
      } : {}),
      wallet: {
        enabled: state.enabled,
        topUpAvailable: state.topUpAvailable,
        balanceKobo: state.balanceKobo,
        paymentPreference: state.paymentPreference,
      },
    } });
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  return requests;
}

test("parent adds any amount to the wallet (wallet-first school)", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 950 });
  const state: WalletState = {
    enabled: true, topUpAvailable: true, balanceKobo: 0,
    paymentPreference: "WALLET_FIRST", entries: [],
  };
  const requests = await parent(page, state);
  await page.goto(`${portal}/students/${studentA}`);
  const card = page.getByRole("region", { name: "Student wallet for Ada" });
  await expect(card).toBeVisible();
  await expect(card.getByText("₦0.00")).toBeVisible();
  await expect(card.getByText(/add money to the wallet first/)).toBeVisible();
  await expect(card.getByText(/pay an invoice directly below/)).toBeVisible();
  await info.attach("parent-wallet-topup-390", {
    body: await page.screenshot({ fullPage: true }), contentType: "image/png",
  });
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow).toBe(false);

  await card.getByLabel(/Amount to add/).fill("5,000.50");
  await card.getByRole("button", { name: "Add money to wallet" }).click();
  await expect(page.getByRole("heading", { name: "Paystack fixture checkout" })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]!.body.amountKobo).toBe(500_050);
  expect(String(requests[0]!.body.requestId)).toMatch(/^[0-9a-f-]{36}$/);
});

test("wallet off with money held: balance and history visible, no top-up form", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 950 });
  const state: WalletState = {
    enabled: false, topUpAvailable: false, balanceKobo: 500_000,
    paymentPreference: "PARENT_CHOOSES",
    entries: [{
      id: "e1", kind: "GRANT", amountKobo: 500_000, targetInvoiceId: null,
      walletTopUp: true, createdAt: now,
    }],
  };
  await parent(page, state);
  await page.goto(`${portal}/students/${studentA}`);
  const card = page.getByRole("region", { name: "Student wallet for Ada" });
  await expect(card).toBeVisible();
  await expect(card.getByText("₦5,000.00").first()).toBeVisible();
  await expect(card.getByText("Added to wallet")).toBeVisible();
  await expect(card.getByText(/switched off for this school/)).toBeVisible();
  await expect(card.getByRole("button", { name: "Add money to wallet" })).toHaveCount(0);
  await expect(card.getByLabel(/Amount to add/)).toHaveCount(0);
});

test("wallet off with nothing held: no wallet card", async ({ page }) => {
  const state: WalletState = {
    enabled: false, topUpAvailable: false, balanceKobo: 0,
    paymentPreference: "PARENT_CHOOSES", entries: [],
  };
  await parent(page, state);
  await page.goto(`${portal}/students/${studentA}`);
  await expect(page.getByRole("heading", { name: "Fees and invoices" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Student wallet for Ada" })).toHaveCount(0);
});

test("bursary sees wallet top-ups and the ledger label", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 950 });
  const permissions = [
    "payment.read", "payment.record", "student-credit.adjust",
    "finance.dashboard.read", "invoice.read",
  ];
  await page.context().addCookies([{ name: "sk_session", value: "fixture-only", url: web }]);
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/auth/me") return route.fulfill({ json: {
      user: { id: studentA, firstName: "Fixture", lastName: "Bursar", email: "fixture@example.test", tourCompletedAt: now },
      school: { id: schoolId, name: "Fixture School", status: "ACTIVE", onboardingStep: 5 },
      roles: [{ key: "bursar", name: "Bursar", permissions }], permissions,
    } });
    if (path === "/api/v1/schools/me") return route.fulfill({ json: {
      id: schoolId, name: "Fixture School", status: "ACTIVE",
    } });
    if (path === "/api/v1/student-credit/config") return route.fulfill({ json: {
      enabled: true, schoolEnabled: true, platformDisabled: false,
      paymentPreference: "PARENT_CHOOSES", autoApply: "OFF",
      canAdjust: true, canConfigureWallet: false, hasCreditEntries: true,
    } });
    if (path === "/api/v1/finance/student-balances") return route.fulfill({ json: {
      currentTerm: null, total: 1, page: 1, limit: 10,
      data: [{
        studentId: studentA, name: "Ada Fixture", admissionNumber: "VF-001",
        className: "JSS1 A", currentTermState: "PARTIAL",
        currentInvoices: [], arrears: [], outstandingKobo: 0, hasOpenInvoices: false,
      }],
    } });
    if (path === `/api/v1/student-credit/students/${studentA}`) return route.fulfill({ json: {
      studentId: studentA, balanceKobo: 500_000, enabled: true, autoApply: "OFF",
      canAdjust: true,
      entries: [{
        id: "20000000-0000-4000-8000-000000000001", studentId: studentA,
        kind: "GRANT", amountKobo: 500_000, sourcePaymentId: paymentId,
        sourceInvoiceId: null, targetInvoiceId: null, reversesEntryId: null,
        reference: `wallet-topup:${paymentId}`, reason: "Parent wallet top-up",
        createdBy: null, createdAt: now,
      }],
    } });
    if (path === "/api/v1/payments") return route.fulfill({ json: {
      data: [{
        id: paymentId, schoolId, invoiceId: null, purpose: "WALLET",
        studentId: studentA, amount: 500_000, method: "PAYSTACK", status: "SUCCESS",
        paystackReference: `PSK-${schoolId}-${paymentId}`, reference: null,
        receiptNumber: null, receiptUrl: null, recordedBy: null,
        paidAt: now, createdAt: now, updatedAt: now,
        allocatedKobo: 0, unappliedKobo: 0, creditGrantedKobo: 500_000,
      }],
      total: 1, page: 1, limit: 50,
    } });
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Unavailable in this fixture" } } });
  });
  await page.goto(`${web}/staff/finance/student-credit`);
  await expect(page.getByRole("heading", { name: "Student wallet", level: 1 })).toBeVisible();
  await page.getByLabel(/Student name or admission number/).fill("Ada");
  await page.getByRole("button", { name: /Ada Fixture/ }).click();
  await expect(page.getByRole("heading", { name: "Wallet top-ups" })).toBeVisible();
  await expect(page.getByText(/Parent wallet top-up/).first()).toBeVisible();
  await expect(page.getByText("Added to wallet")).toBeVisible();
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow).toBe(false);
});
