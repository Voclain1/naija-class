import { expect, test, type Page } from "@playwright/test";
import { expectFinanceBounds } from "../fixtures/finance-boundaries.js";
import type {
  ParentBankTransferAvailabilityDto,
  ParentBankTransferCheckoutDto,
  ParentBankTransferClaimDto,
  StaffBankTransferClaimDto,
} from "@school-kit/types";

const portal = "http://localhost:3002";
const web = "http://localhost:3001";
const student = "10000000-0000-4000-8000-000000000001";
const invoice = "10000000-0000-4000-8000-000000000002";
const instalment = "10000000-0000-4000-8000-000000000003";
const checkoutId = "10000000-0000-4000-8000-000000000004";
const claimId = "10000000-0000-4000-8000-000000000005";
const school = "Virgo Fidelis Montessori School";
const path = `/api/portal/students/${student}/invoices`;
const destination = { bankName: "Fixture Bank", accountName: `${school} — fictional fixture`, accountNumber: "0001234567" };
const now = () => new Date().toISOString();
const checkout: ParentBankTransferCheckoutDto = {
  id: checkoutId, invoiceId: invoice, installmentId: null, expectedKobo: 4500000,
  destination, referenceCode: "SK-FIXTURE", expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  destinationChangedSinceIssued: false, superseded: false, amountChangedSinceIssued: false, currentPayableKobo: 4500000,
};
const pending: ParentBankTransferClaimDto = {
  id: claimId, checkoutId, invoiceId: invoice, installmentId: null, status: "PENDING",
  claimedKobo: 1250050, payerName: "Fixture Parent", transferredAt: now(), bankReference: "BANK-FIXTURE",
  hasProof: false, proofStatus: null, paidToPreviousAccount: false, submittedAt: now(), confirmedKobo: null, appliedKobo: null, receiptAvailable: false, paymentId: null,
  rejectReasonCode: null, rejectNote: null, canResubmit: false, resubmissionOf: null, decidedAt: null,
  invoiceStatus: "ISSUED", invoiceWithdrawn: false,
};

async function guardian(page: Page, options: { available?: boolean; changed?: boolean; claims?: ParentBankTransferClaimDto[]; failFirstClaim?: boolean; unified?: boolean } = {}) {
  await page.context().addCookies([{ name: "sk_portal_session", value: "fixture-only", url: portal }]);
  const requests: { path: string; body: string; key?: string }[] = [];
  await page.route("**/api/portal/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === `/api/portal/students/${student}`) return route.fulfill({ json: {
      id: student, firstName: "Ada", lastName: "Fixture", admissionNumber: "VF-001",
      currentEnrollment: null,
    } });
    if (pathname === "/api/portal/school") return route.fulfill({ json: { name: school, logoUrl: null, phone: null } });
    if (pathname === "/api/portal/me/consent") return route.fulfill({ json: { current: true } });
    if (pathname === `/api/portal/students/${student}/payment-options`) return route.fulfill({ json: {
      studentId: student,
      invoices: [{ invoiceId: invoice, termName: "First term", isCurrentTerm: false, status: "ISSUED", balanceKobo: 4500000,
        targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 4500000 }, { installmentId: instalment, label: "Instalment 1", payableKobo: 2250000 }],
        methods: { paystack: { available: true }, bankTransfer: { available: options.available ?? true } } }],
    } });
    if (pathname === path) return route.fulfill({ json: { data: [{
      id: invoice, studentId: student, term: { name: "First term" }, totalAmount: 4500000,
      totalDue: 4500000, totalDiscount: 0, totalPaid: 0, status: "ISSUED", items: [], dueDate: null,
      installments: [{ id: instalment, dueDate: "2026-12-15", outstanding: 2250000 }],
    }] } });
    if (pathname === `${path}/${invoice}/bank-transfer`) {
      const response: ParentBankTransferAvailabilityDto = {
        available: options.available ?? true, unavailableReason: options.available === false ? "FEATURE_OFF" : null,
        invoiceId: invoice, openCheckout: null, supersededCheckout: options.changed ? {
          id: checkoutId, installmentId: null, referenceCode: checkout.referenceCode,
          expectedKobo: checkout.expectedKobo, expiresAt: checkout.expiresAt,
        } : null, claims: options.claims ?? [],
        targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 4500000 },
          { installmentId: instalment, label: "Instalment 1", payableKobo: 2250000 }],
      };
      return route.fulfill({ json: response });
    }
    if (request.method() === "POST" && pathname.includes("bank-transfer")) {
      requests.push({ path: pathname, body: request.postData() ?? "", key: request.headers()["idempotency-key"] });
      if (pathname.endsWith("/checkouts")) {
        const data = request.postDataJSON() as { installmentId?: string };
        return route.fulfill({ status: 201, json: {
          ...checkout, installmentId: data.installmentId ?? null,
          currentPayableKobo: data.installmentId ? 2250000 : 4500000,
          destinationChangedSinceIssued: options.changed ?? false, superseded: options.changed ?? false,
          destination: options.changed ? null : checkout.destination,
        } });
      }
      if (options.failFirstClaim && requests.filter((row) => row.path.endsWith("/claims")).length === 1) {
        return route.fulfill({ status: 503, json: { error: { message: "Try again in a moment." } } });
      }
      return route.fulfill({ status: 201, json: pending });
    }
    if (pathname.endsWith("/pay")) {
      requests.push({ path: pathname, body: request.postData() ?? "" });
      return route.fulfill({ json: { authorizationUrl: "https://checkout.paystack.com/fixture" } });
    }
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  await page.route("https://checkout.paystack.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Fixture Paystack checkout</h1>" }));
  await page.goto(`${portal}/students/${student}`);
  return requests;
}

test("disabled guardian method leaves the existing Paystack request and redirect intact", async ({ page }) => {
  const requests = await guardian(page, { available: false });
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible();
  // Checkout 2.0: explicit selection even when Paystack is the only method;
  // tapping Pay alone must not redirect.
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await expect(page.getByRole("button", { name: "Direct bank transfer" })).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Pay with Paystack" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Paystack checkout" })).toBeVisible();
  const payBodies = requests.map((row) => JSON.parse(row.body) as { returnTo?: string; requestId?: string });
  expect(payBodies).toHaveLength(1);
  expect(payBodies[0]).toMatchObject({ returnTo: "portal" });
  // Guardian idempotency key (docs/checkout-v2-api.md).
  expect(payBodies[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/);
});

for (const viewport of [{ width: 320, height: 844 }, { width: 390, height: 844 }, { width: 1280, height: 960 }]) {
  test(`guardian checkout and partial instalment submission at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: portal });
    const requests = await guardian(page);
    await page.getByRole("button", { name: "Pay ₦22,500.00", exact: true }).click();
    await page.getByRole("button", { name: "Direct bank transfer", exact: true }).click();
    const surface = page.getByRole("region", { name: "Direct bank transfer checkout" });
    await expect(surface.getByText(school, { exact: true })).toBeVisible();
    await expect(surface.getByText("0001234567")).toBeVisible();
    await expect(surface.getByText(invoice, { exact: false })).toHaveCount(0);
    await expect(surface.getByText("₦22,500.00")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expectFinanceBounds(surface, "guardian transfer checkout and instalment controls");
    await info.attach("checkout", { body: await surface.screenshot({ path: info.outputPath(`transfer-${viewport.width}-preview.png`) }), contentType: "image/png" });
    await surface.getByRole("button", { name: "Copy account number" }).click();
    await expect(surface.getByText("Account number copied.")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("0001234567");
    await surface.getByLabel("Proof of payment (optional)").setInputFiles({
      name: "wrong.txt", mimeType: "text/plain", buffer: Buffer.from("fictional"),
    });
    await expect(surface.getByRole("alert")).toContainText("supported proof file");
    await expect(surface.getByRole("button", { name: "I’ve made the transfer" })).toBeDisabled();
    await surface.getByLabel("Proof of payment (optional)").setInputFiles([]);
    await surface.getByLabel("Amount transferred (₦)").fill("12500.50");
    await surface.getByLabel("Payer account name").fill("Fixture Parent");
    const yesterday = new Date(Date.now() - 86_400_000);
    const local = new Date(yesterday.getTime() - yesterday.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    await surface.getByLabel(/Transfer date and time/).fill(local);
    await surface.getByRole("button", { name: "I’ve made the transfer" }).evaluate((button: HTMLButtonElement) => {
      button.click();
      button.click();
    });
    await expect(surface.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();
    expect(requests[0]?.body).toBe(JSON.stringify({ installmentId: instalment }));
    expect(requests.filter((row) => row.path.endsWith("/claims"))).toHaveLength(1);
    expect(requests[1]?.body).toMatch(/name="amountKobo"\r?\n\r?\n1250050/);
    expect(requests[1]?.key).toMatch(/^[a-z0-9-]+$/i);
    await info.attach("pending", { body: await surface.screenshot({ path: info.outputPath(`pending-${viewport.width}-preview.png`) }), contentType: "image/png" });
  });
}

test("changed destination is blocked and confirmed receipts use authoritative status", async ({ page }, info) => {
  const requests = await guardian(page, { changed: true, claims: [{
    ...pending, status: "APPROVED", appliedKobo: 1250050, confirmedKobo: 1250050, receiptAvailable: true,
  }, {
    ...pending, id: instalment, status: "REJECTED", rejectNote: "Check the reference.", canResubmit: true,
  }] });
  await expect(page.getByRole("heading", { name: "Payment confirmed" })).toBeVisible();
  await expect(page.getByText(/school issued a receipt/)).toBeVisible();
  await expect(page.getByText("Check the reference.")).toBeVisible();
  const originalViewport = page.viewportSize();
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 950 });
    await info.attach(`approved-${width}`, { body: await page.getByRole("region", { name: "Payment confirmed" }).screenshot({ path: info.outputPath(`approved-${width}-preview.png`) }), contentType: "image/png" });
    await info.attach(`rejected-${width}`, { body: await page.getByRole("region", { name: "Transfer submission rejected" }).screenshot({ path: info.outputPath(`rejected-${width}-preview.png`) }), contentType: "image/png" });
  }
  if (originalViewport) await page.setViewportSize(originalViewport);
  await page.getByRole("button", { name: "Correct and resubmit" }).click();
  await expect(page.getByLabel("Payer account name")).toBeVisible();
  await expect(page.getByText("0001234567")).toHaveCount(0);
  await page.getByRole("button", { name: "Back to invoice" }).click();
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await page.getByRole("button", { name: "Direct bank transfer", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "bank details changed" })).toBeVisible();
  await expect(page.getByRole("button", { name: "I’ve made the transfer" })).toHaveCount(0);
  await page.getByRole("button", { name: "Report a transfer already sent to the previous account" }).click();
  await expect(page.getByText("0001234567")).toHaveCount(0);
  await page.getByLabel("Amount transferred (₦)").fill("12500.50");
  await page.getByLabel("Payer account name").fill("Fixture Parent");
  const yesterday = new Date(Date.now() - 86_400_000);
  await page.getByLabel(/Transfer date and time/).fill(yesterday.toISOString().slice(0, 16));
  await page.getByRole("button", { name: "I’ve made the transfer" }).click();
  expect(requests.filter((item) => item.path.endsWith("/claims"))).toHaveLength(0);
  await page.getByRole("checkbox", { name: /already transferred to the previous account/ }).check();
  await page.getByRole("button", { name: "I’ve made the transfer" }).click();
  await expect(page.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();
  expect(requests.at(-1)?.body).toMatch(/name="paidToPreviousAccount"\r?\n\r?\ntrue/);
});

test("whole-invoice retry reuses the submission key and supports a proof upload", async ({ page }) => {
  const requests = await guardian(page, { failFirstClaim: true });
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await page.getByRole("button", { name: "Direct bank transfer", exact: true }).click();
  const surface = page.getByRole("region", { name: "Direct bank transfer checkout" });
  await surface.getByLabel("Amount transferred (₦)").fill("45000");
  await surface.getByLabel("Payer account name").fill("Fixture Parent");
  const now = new Date();
  await surface.getByLabel(/Transfer date and time/).fill(new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16));
  await surface.getByLabel("Proof of payment (optional)").setInputFiles({
    name: "fixture.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.7 fictional sandbox proof"),
  });
  const submit = surface.getByRole("button", { name: "I’ve made the transfer" });
  await submit.click();
  await expect(surface.getByRole("alert").filter({ hasText: "Try again in a moment." })).toBeVisible();
  await submit.click();
  await expect(surface.getByRole("heading", { name: "Awaiting school confirmation" })).toBeVisible();
  const claims = requests.filter((row) => row.path.endsWith("/claims"));
  expect(claims).toHaveLength(2);
  expect(claims[0]?.key).toBe(claims[1]?.key);
  expect(claims[1]?.body).toContain('filename="fixture.pdf"');
  expect(requests[0]?.body).toBe("{}");
});

const staffClaim: StaffBankTransferClaimDto = {
  id: claimId, status: "PENDING", invoiceId: invoice, installmentId: instalment, studentId: student,
  studentName: "Ada Fixture", guardianName: "Fixture Parent", admissionNumber: "VF-001",
  referenceCode: "SK-FIXTURE", claimedKobo: 1250050, payerName: "Fixture Parent", transferredAt: now(),
  bankReference: "BANK-FIXTURE", hasProof: true, proofStatus: "CLEAN", viaPublicLink: false, paidToPreviousAccount: false, proofMime: "application/pdf", destination,
  destinationChanged: false, invoiceStatus: "ISSUED", invoiceWithdrawn: false, repointedToInvoiceId: null,
  invoiceBalanceKobo: 4500000,
  targetBalanceKobo: 2250000, possibleDuplicate: false, submittedAt: now(), resubmissionOf: null, decision: null,
};

async function staff(page: Page, permissions: string[], settingsPage = false, quarantine = false) {
  await page.context().addCookies([{ name: "sk_session", value: "fixture-only", url: web }]);
  const decisions: Record<string, unknown>[] = [];
  let claim: StaffBankTransferClaimDto = quarantine ? { ...staffClaim, proofStatus: "QUARANTINED" } : staffClaim;
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/auth/me") return route.fulfill({ json: {
      user: { id: student, firstName: "Fixture", lastName: "Bursar", email: "fixture@example.test", tourCompletedAt: "2026-11-30T10:00:00Z" },
      school: { id: invoice, name: school, status: "ACTIVE", onboardingStep: 5 },
      roles: [{ key: settingsPage ? "owner" : "bursar", name: settingsPage ? "Owner" : "Bursar", permissions }], permissions,
    } });
    if (path === "/api/v1/schools/me/paystack-setup-request") return route.fulfill({ json: null });
    if (path === "/api/v1/schools/me") return route.fulfill({ json: {
      id: invoice, name: school, status: "ACTIVE", bankName: destination.bankName,
      bankAccountName: destination.accountName, bankAccountNumber: destination.accountNumber,
      bankDetailsEnabled: false, paystackSubaccountCode: null, paystackPaymentsEnabled: false,
    } });
    if (path.endsWith("/bank-transfer/settings")) {
      const settings = {
        ...destination, enabled: false, platformFeatureEnabled: true, destinationComplete: true,
        effective: false, unavailableReason: "SCHOOL_NOT_OPTED_IN", pendingClaimCount: 1,
      };
      if (route.request().method() !== "PUT") return route.fulfill({ json: settings });
      const body = route.request().postDataJSON() as Record<string, unknown>;
      decisions.push(body);
      if (!body.currentPassword) return route.fulfill({ status: 403, json: {
        error: { code: "REAUTHENTICATION_REQUIRED", message: "Current password is required." },
      } });
      return route.fulfill({ json: { ...settings, accountNumber: body.accountNumber, enabled: true, effective: true, unavailableReason: null } });
    }
    if (path.endsWith("/bank-transfers")) return route.fulfill({ json: { data: [claim], total: 1, page: 1, limit: 25 } });
    if (path.endsWith(`/bank-transfers/${claimId}`)) return route.fulfill({ json: claim });
    if (path.endsWith("/proof/rescan")) {
      claim = { ...claim, proofStatus: "CLEAN" };
      return route.fulfill({ json: { proofStatus: "CLEAN", removed: false } });
    }
    if (path.endsWith("/proof/download")) return route.fulfill({
      contentType: "application/pdf", body: "%PDF-fixture", headers: { "Content-Disposition": 'attachment; filename="proof.pdf"', "Access-Control-Expose-Headers": "Content-Disposition" },
    });
    if (path.endsWith("/receipt")) return route.fulfill({ json: { url: "https://example.test/fictional-receipt.pdf", expiresAt: now() } });
    if (path.endsWith("/reject")) {
      const input = route.request().postDataJSON() as Record<string, unknown>;
      decisions.push(input);
      claim = { ...claim, status: "REJECTED", decision: {
        decidedAt: now(), decidedBy: "Fixture Bursar", verifiedKobo: null, appliedKobo: null,
        unappliedKobo: null, bankTransactionId: null, bankCreditedAt: null, paymentId: null, paymentStatus: null,
        receiptNumber: null, receiptIssued: false, rejectReasonCode: "NOT_RECEIVED", rejectNote: "Check your reference.",
      } };
      return route.fulfill({ json: claim });
    }
    if (path.endsWith("/approve")) {
      const input = route.request().postDataJSON() as Record<string, unknown>;
      decisions.push(input);
      if (!input.confirmUnapplied) return route.fulfill({ status: 409, json: { error: {
        code: "BANK_TRANSFER_UNAPPLIED_CONFIRMATION_REQUIRED", message: "Some funds are unapplied.",
        details: { verifiedKobo: 1250050, appliedKobo: 1000000, unappliedKobo: 250050 },
      } } });
      claim = { ...claim, status: "APPROVED", decision: {
        decidedAt: now(), decidedBy: "Fixture Bursar", verifiedKobo: 1250050, appliedKobo: 1000000,
        unappliedKobo: 250050, bankTransactionId: "BANK-FIXTURE", bankCreditedAt: now(),
        paymentId: invoice, paymentStatus: "SUCCESS", receiptNumber: "VF-R-001", receiptIssued: true, rejectReasonCode: null, rejectNote: null,
      } };
      return route.fulfill({ json: { claim } });
    }
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  await page.goto(`${web}/staff/${settingsPage ? "settings/finance/payments" : "finance/bank-transfers"}`);
  return decisions;
}

for (const width of [390, 1440]) {
  test(`staff review requires independent and unapplied confirmations at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const decisions = await staff(page, ["payment.read", "payment.record"]);
    await page.getByRole("button", { name: /Ada Fixture/ }).click();
    await expect(page.getByRole("heading", { name: "Ada Fixture" })).toBeVisible();
    await info.attach("staff-review", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
    await page.getByLabel("Actual credited amount (₦)").fill("12500.50");
    await page.getByLabel("Bank transaction ID").fill("BANK-FIXTURE");
    await page.getByLabel(/Bank credit date and time/).fill("2026-11-30T12:00");
    await page.getByRole("button", { name: "Confirm and record payment" }).click();
    expect(decisions).toHaveLength(0);
    await page.getByLabel(/independently verified/).check();
    await page.getByRole("button", { name: "Confirm and record payment" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Some funds are unapplied" })).toBeVisible();
    await page.getByLabel(/leave the remaining funds unapplied/).check();
    await page.getByRole("button", { name: "Confirm and record payment" }).click();
    await expect(page.getByRole("heading", { name: "Decision history" })).toBeVisible();
    await expect(page.getByText("VF-R-001")).toBeVisible();
    expect(decisions).toHaveLength(2);
    await page.getByRole("button", { name: "Request receipt link" }).click();
    await expect(page.getByRole("link", { name: "Open receipt" })).toHaveAttribute("href", "https://example.test/fictional-receipt.pdf");
  });
}

test("read-only finance staff can view the queue and cannot post or reject", async ({ page }) => {
  const decisions = await staff(page, ["payment.read"]);
  await page.getByRole("button", { name: /Ada Fixture/ }).click();
  await expect(page.getByRole("heading", { name: "Ada Fixture" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm and record payment" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reject claim" })).toHaveCount(0);
  expect(decisions).toHaveLength(0);
});

test("staff rejection sends the selected reason and resubmission decision", async ({ page }) => {
  const decisions = await staff(page, ["payment.read", "payment.record"]);
  await page.getByRole("button", { name: /Ada Fixture/ }).click();
  await page.getByRole("button", { name: "Reject claim" }).click();
  await page.locator("select[name=reason]").selectOption("NOT_RECEIVED");
  await page.getByLabel("Note for the parent (optional)").fill("Check your reference.");
  await page.getByRole("button", { name: "Reject transfer submission" }).click();
  await expect(page.getByRole("heading", { name: "Decision history" })).toBeVisible();
  await expect(page.getByText(/Check your reference/)).toBeVisible();
  expect(decisions).toEqual([{ reasonCode: "NOT_RECEIVED", note: "Check your reference.", allowResubmission: true }]);
});

test("owner can configure bank transfer separately with password reauthentication", async ({ page }, info) => {
  const requests = await staff(page, ["*"], true);
  const settings = page.getByRole("region", { name: "Direct bank transfer checkout" });
  await expect(settings.getByText("Turned off for guardians")).toBeVisible();
  await info.attach("bank-settings", { body: await settings.screenshot(), contentType: "image/png" });
  await settings.getByLabel("Offer direct bank transfer").check();
  await settings.getByLabel("Account number").fill("0001234568");
  await settings.getByRole("button", { name: "Save bank transfer settings" }).click();
  await expect(settings.getByRole("alert")).toContainText("Enter your current password");
  await settings.getByLabel(/Current password/).fill("fictional-password");
  await settings.getByRole("button", { name: "Save bank transfer settings" }).click();
  await expect(settings.getByText("Available to guardians")).toBeVisible();
  expect(requests).toEqual([
    { enabled: true, accountNumber: "0001234568" },
    { enabled: true, accountNumber: "0001234568", currentPassword: "fictional-password" },
  ]);
});

test("public checkout works without a session and requires explicit method selection", async ({ page }, info) => {
  const token = `${invoice}.${"a".repeat(43)}`;
  const publicApi = `/api/public-pay/${token}`;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(`**${publicApi}**`, (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === publicApi) return route.fulfill({ json: {
      schoolName: school, studentDisplayName: "Ada F.", termLabel: "First term",
      invoiceState: "PAYABLE", expiresAt: checkout.expiresAt, openCheckout: null, supersededCheckout: null, claims: [],
      targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 4500000 }],
      methods: { bankTransfer: { available: true }, paystack: { available: true, url: "https://paystack.com/pay/fictional" } },
    } });
    if (pathname.endsWith("/checkout")) return route.fulfill({ status: 201, json: checkout });
    return route.fulfill({ status: 404 });
  });
  await page.goto(`${portal}/pay/${token}`);
  // Checkout 2.0: the legacy provider URL is never exposed as a link; online
  // payment is a selectable method that starts only on explicit continue.
  await expect(page.getByRole("link", { name: "Pay with Paystack" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Pay online with Paystack/ })).toBeVisible();
  await expect(page.getByText("Ada F.")).toBeVisible();
  await info.attach("public-methods", { body: await page.screenshot({ path: info.outputPath("public-methods-preview.png") }), contentType: "image/png" });
  await page.getByRole("button", { name: /Direct bank transfer/ }).click();
  await page.getByRole("button", { name: "Continue with bank transfer" }).click();
  await expect(page.getByText("0001234567")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await info.attach("public-checkout", { body: await page.screenshot({ fullPage: true, path: info.outputPath("public-transfer-preview.png") }), contentType: "image/png" });
});


test("staff can download proof only after a clean scan", async ({ page }) => {
  await staff(page, ["payment.read", "payment.record"], false, true);
  await page.getByRole("button", { name: /Ada Fixture/ }).click();
  await expect(page.getByText("Proof quarantined pending a successful scan.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Download scanned proof" })).toHaveCount(0);
  await page.getByRole("button", { name: "Rescan proof" }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download scanned proof" }).click();
  expect((await download).suggestedFilename()).toBe("proof.pdf");
});

test("existing bank details form sends reauthentication for destination edits", async ({ page }) => {
  await staff(page, ["*"], true);
  let saved: Record<string, unknown> | undefined;
  await page.route("**/api/v1/schools/me", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saved = route.request().postDataJSON();
    return route.fulfill({ json: {
      bankName: destination.bankName, bankAccountName: destination.accountName, bankAccountNumber: "0009876543",
      bankDetailsEnabled: false,
    } });
  });
  await page.getByRole("form", { name: "Bank transfer details" }).getByLabel("Account number").fill("0009876543");
  await page.getByLabel("Current password to change the bank account").fill("fictional-password");
  await page.getByRole("button", { name: "Save bank details" }).click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  expect(saved).toMatchObject({ bankAccountNumber: "0009876543", currentPassword: "fictional-password" });
  await expect(page.getByLabel("Current password to change the bank account")).toHaveCount(0);
});


for (const width of [390, 1280]) {
  test(`unified checkout offers both eligible methods on an older invoice at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 950 });
    const requests = await guardian(page, { unified: true });
    await page.getByRole("button", { name: /Pay full balance/ }).click();
    const methods = page.getByRole("region", { name: "Payment methods" });
    await expect(methods.getByRole("heading", { name: "Choose how to pay" })).toBeVisible();
    await expect(methods.getByRole("complementary", { name: "Payment summary" })).toBeVisible();
    await expect(methods.getByText(invoice, { exact: false })).toHaveCount(0);
    await expect(methods.getByText("₦45,000.00")).toBeVisible();
    await expect(methods.getByRole("button", { name: "Pay with Paystack" })).toBeVisible();
    await expect(methods.getByRole("button", { name: "Direct bank transfer" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await info.attach(`checkout-${width}`, { body: await methods.screenshot({ path: info.outputPath(`methods-${width}-preview.png`) }), contentType: "image/png" });
    await page.getByRole("button", { name: "Back to invoice" }).click();
    await page.getByRole("button", { name: "Pay ₦22,500.00" }).click();
    await expect(methods.getByText("₦22,500.00")).toBeVisible();
    await methods.getByRole("button", { name: "Pay with Paystack" }).click();
    await expect(page.getByRole("heading", { name: "Fixture Paystack checkout" })).toBeVisible();
    expect(JSON.parse(requests.at(-1)?.body ?? "{}").installmentId).toBe(instalment);
  });
}

test("an open payment choice keeps every other payment button disabled", async ({ page }) => {
  // Finance 2.0 audit: the cleanup that hid the whole-invoice button also
  // re-enabled the per-instalment buttons, so a second selection (and, for a
  // bank-only school, a second checkout) could replace the one on screen.
  await page.setViewportSize({ width: 390, height: 950 });
  const requests = await guardian(page, { unified: true });
  const instalmentButton = page.getByRole("button", { name: "Pay ₦22,500.00", exact: true });
  await instalmentButton.click();
  await expect(page.getByRole("region", { name: "Payment methods" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay full balance/ })).toHaveCount(0);
  await expect(instalmentButton).toBeDisabled();
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Back to invoice" }).click();
  await expect(instalmentButton).toBeEnabled();
  await expect(page.getByRole("button", { name: /Pay full balance/ })).toBeVisible();
});

test("finance student search keeps current paid invoices and earlier arrears visible", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 950 });
  await staff(page, ["*"], true);
  const row = (invoiceId: string, termName: string, status: string, balanceKobo: number) => ({
    invoiceId, termName, status, academicYearLabel: "2026/2027", supplementary: false,
    totalDueKobo: 4500000, totalPaidKobo: 4500000 - balanceKobo, balanceKobo,
    dueDate: null, pendingBankTransferClaims: balanceKobo > 0 ? 1 : 0,
  });
  await page.route("**/api/v1/finance/student-balances?**", (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    expect(q).toBe("Ada");
    return route.fulfill({ json: { total: 2, limit: 10, page: 1, data: [{
      studentId: student, name: "Ada Fixture", admissionNumber: "VF-001", className: "JSS 2 A",
      currentTermState: "PAID", hasOpenInvoices: true, outstandingKobo: 2250000,
      currentInvoices: [row(invoice, "Second Term", "PAID", 0)],
      arrears: [row(instalment, "First Term", "PARTIALLY_PAID", 2250000)],
    }, {
      studentId: claimId, name: "Ada Noinvoice", admissionNumber: "VF-002", className: "JSS 2 A",
      currentTermState: "NO_INVOICE", hasOpenInvoices: false, outstandingKobo: 0, currentInvoices: [], arrears: [],
    }] } });
  });
  await page.goto(`${web}/staff/finance/dashboard`);
  const search = page.getByRole("region", { name: "Student invoice search" });
  await search.getByLabel("Student name or admission number").fill("Ada");
  await expect(search.getByRole("link", { name: /Second Term/ })).toBeVisible();
  await expect(search.getByRole("link", { name: /First Term/ })).toBeVisible();
  await expect(search.getByRole("link", { name: /awaiting verification/ })).toHaveAttribute("href", new RegExp(instalment));
  await expect(search.getByText("No open invoice", { exact: true })).toBeVisible();
  await info.attach("finance-search-390", { body: await search.screenshot(), contentType: "image/png" });
});
