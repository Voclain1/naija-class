import { expect, test, type Page, type TestInfo } from "@playwright/test";

// Checkout 2.0 — guardian portal + return-route consistency (issue #613).
//
// Fully mocked API/provider with fictional records: no real school, student,
// bank account or Paystack session is touched. The public capability page is
// covered here only for the states it already exposes (method availability,
// expired/revoked link); on-demand public online initiation and /pay/return
// are owned by the public-checkout workstream and must add their own specs
// against docs/checkout-v2-api.md when they land.
//
// Screenshots land in the Playwright output dir (test-results/…) via
// info.outputPath and are also attached to the report. The -preview.png
// suffix matches ci.yml's always-uploaded preview-screenshot artifact glob,
// so a green CI run still publishes them. See testing-and-screenshots.md
// in the frontend worktree root for how to run this file and collect them.

const portal = "http://localhost:3002";
const student = "20000000-0000-4000-8000-000000000001";
const invoice = "20000000-0000-4000-8000-000000000002";
const instalment = "20000000-0000-4000-8000-000000000003";
const checkoutId = "20000000-0000-4000-8000-000000000004";
const paymentId = "20000000-0000-4000-8000-000000000005";
const school = "Fixture Academy (fictional)";
const destination = {
  bankName: "Fixture Bank",
  accountName: "Fixture Academy — fictional fixture",
  accountNumber: "0001234567",
};

async function shot(page: Page, info: TestInfo, name: string) {
  const body = await page.screenshot({ path: info.outputPath(`${name}-preview.png`), fullPage: true });
  await info.attach(name, { body, contentType: "image/png" });
}

type GuardianOptions = {
  paystack?: boolean;
  bankTransfer?: boolean;
  optionsStatus?: number;
  /** Sequence of POST …/pay responses; last one repeats. */
  payResponses?: { status: number; json: unknown; delayMs?: number }[];
  totalPaid?: number;
  status?: string;
  receipts?: unknown[];
  claims?: unknown[];
};

async function guardian(page: Page, opts: GuardianOptions = {}) {
  await page.context().addCookies([{ name: "sk_portal_session", value: "fixture-only", url: portal }]);
  const calls = { pay: [] as unknown[], checkouts: 0, options: 0, invoices: 0, claims: 0 };
  const payQueue = [...(opts.payResponses ?? [])];
  const totalPaid = opts.totalPaid ?? 0;

  await page.route("**/api/portal/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === `/api/portal/students/${student}`) {
      return route.fulfill({ json: { id: student, firstName: "Ada", lastName: "Fixture", admissionNumber: "FX-001", currentEnrollment: null } });
    }
    if (pathname === "/api/portal/school") return route.fulfill({ json: { name: school, logoUrl: null, phone: null } });
    if (pathname === "/api/portal/me/consent") return route.fulfill({ json: { current: true } });
    if (pathname === `/api/portal/students/${student}/payment-options`) {
      calls.options += 1;
      if (opts.optionsStatus && calls.options === 1) {
        return route.fulfill({ status: opts.optionsStatus, json: { error: { message: "Fixture failure" } } });
      }
      return route.fulfill({ json: {
        studentId: student,
        invoices: [{
          invoiceId: invoice, termName: "First term", academicYearLabel: "2026/2027", isCurrentTerm: true,
          supplementary: false, status: opts.status ?? "ISSUED", totalDueKobo: 4500000,
          balanceKobo: 4500000 - totalPaid, dueDate: null, pendingBankTransferClaims: 0,
          targets: [
            { installmentId: null, label: "Whole invoice", payableKobo: 4500000 - totalPaid },
            { installmentId: instalment, label: "Instalment 1", payableKobo: 2250000 },
          ],
          methods: {
            paystack: { available: opts.paystack ?? true, unavailableReason: opts.paystack === false ? "PAYSTACK_NOT_ENABLED" : null },
            bankTransfer: { available: opts.bankTransfer ?? true, unavailableReason: opts.bankTransfer === false ? "FEATURE_OFF" : null },
          },
        }],
      } });
    }
    if (pathname === `/api/portal/students/${student}/invoices`) {
      calls.invoices += 1;
      return route.fulfill({ json: { data: [{
        id: invoice, studentId: student, term: { name: "First term" }, totalAmount: 4500000,
        totalDue: 4500000, totalDiscount: 0, totalPaid, status: opts.status ?? "ISSUED",
        items: [], dueDate: null, pendingBankTransferClaims: 0,
        installments: [{ id: instalment, dueDate: "2026-12-15", outstanding: 2250000 }],
        receipts: opts.receipts ?? [],
      }] } });
    }
    if (pathname.endsWith("/bank-transfer") && request.method() === "GET") {
      return route.fulfill({ json: {
        available: opts.bankTransfer ?? true, unavailableReason: null, invoiceId: invoice,
        openCheckout: null, supersededCheckout: null, claims: opts.claims ?? [],
        targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 4500000 - totalPaid }],
      } });
    }
    if (request.method() === "POST" && pathname.endsWith("/bank-transfer/checkouts")) {
      calls.checkouts += 1;
      const data = request.postDataJSON() as { installmentId?: string };
      return route.fulfill({ status: 201, json: {
        id: checkoutId, invoiceId: invoice, installmentId: data.installmentId ?? null,
        expectedKobo: data.installmentId ? 2250000 : 4500000 - totalPaid, destination,
        referenceCode: "SK-FIXTURE", expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        destinationChangedSinceIssued: false, superseded: false, amountChangedSinceIssued: false,
        currentPayableKobo: data.installmentId ? 2250000 : 4500000 - totalPaid,
      } });
    }
    if (request.method() === "POST" && pathname.endsWith("/pay")) {
      calls.pay.push(request.postDataJSON());
      const next = payQueue.length > 1 ? payQueue.shift()! : payQueue[0];
      if (next?.delayMs) await new Promise((resolve) => setTimeout(resolve, next.delayMs));
      if (next) return route.fulfill({ status: next.status, json: next.json as never });
      return route.fulfill({ json: { authorizationUrl: "https://checkout.paystack.com/fixture", reference: "PSK-FIXTURE" } });
    }
    if (pathname.startsWith("/api/portal/payments/")) {
      return route.fulfill({ json: {
        id: paymentId, invoiceId: invoice, studentId: student, installmentId: null,
        amount: 4500000, allocatedKobo: 4500000, unappliedKobo: 0, method: "PAYSTACK",
        status: "SUCCESS", receiptStatus: "ISSUED",
        paidAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      } });
    }
    if (pathname.endsWith("/receipt.pdf")) {
      return route.fulfill({
        contentType: "application/pdf", body: "%PDF-1.7 fictional receipt",
        headers: { "Content-Disposition": 'attachment; filename="receipt-fixture.pdf"' },
      });
    }
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  // The mocked provider page: navigation there proves the redirect target
  // without leaving the fixture.
  await page.route("https://checkout.paystack.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Fixture Paystack checkout</h1>" }));

  await page.goto(`${portal}/students/${student}`);
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible();
  return calls;
}

for (const viewport of [
  { name: "desktop", width: 1280, height: 960 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(`both methods: explicit selection, instalment, DBT instructions (${viewport.name})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const calls = await guardian(page);
    await shot(page, info, `checkout-invoice-${viewport.name}`);

    // Tapping Pay opens selection; it must not start anything by itself.
    await page.getByRole("button", { name: /Pay full balance/ }).click();
    const methods = page.getByRole("region", { name: "Payment methods" });
    await expect(methods.getByRole("heading", { name: "Choose how to pay" })).toBeVisible();
    await expect(methods.getByRole("button", { name: "Pay with Paystack" })).toBeVisible();
    await expect(methods.getByRole("button", { name: "Direct bank transfer" })).toBeVisible();
    expect(calls.pay).toHaveLength(0);
    expect(calls.checkouts).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await shot(page, info, `checkout-selection-both-${viewport.name}`);

    await page.getByRole("button", { name: "Back to invoice" }).click();
    await page.getByRole("button", { name: "Pay ₦22,500.00", exact: true }).click();
    await expect(methods.getByText("₦22,500.00")).toBeVisible();
    await methods.getByRole("button", { name: "Direct bank transfer" }).click();
    const surface = page.getByRole("region", { name: "Direct bank transfer checkout" });
    await expect(surface.getByText(destination.accountNumber)).toBeVisible();
    await expect(surface.getByText("SK-FIXTURE")).toBeVisible();
    expect(calls.checkouts).toBe(1);
    await shot(page, info, `checkout-dbt-instructions-${viewport.name}`);
  });
}

test("Paystack-only still requires explicit selection; duplicate clicks start one session", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const calls = await guardian(page, {
    bankTransfer: false,
    payResponses: [{ status: 200, delayMs: 600, json: { authorizationUrl: "https://checkout.paystack.com/fixture", reference: "PSK-FIXTURE" } }],
  });
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  const methods = page.getByRole("region", { name: "Payment methods" });
  await expect(methods.getByRole("button", { name: "Pay with Paystack" })).toBeVisible();
  await expect(methods.getByRole("button", { name: "Direct bank transfer" })).toHaveCount(0);
  expect(calls.pay).toHaveLength(0); // no auto-redirect
  await shot(page, info, "checkout-selection-paystack-only-mobile");

  const card = methods.getByRole("button", { name: "Pay with Paystack" });
  await card.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(page.getByText("Starting your payment…")).toBeVisible();
  await shot(page, info, "checkout-pending-mobile");
  await expect(page.getByRole("heading", { name: "Fixture Paystack checkout" })).toBeVisible();
  expect(calls.pay).toHaveLength(1);
});

test("DBT-only: no checkout is created until transfer is explicitly selected", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  const calls = await guardian(page, { paystack: false });
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  const methods = page.getByRole("region", { name: "Payment methods" });
  await expect(methods.getByRole("button", { name: "Direct bank transfer" })).toBeVisible();
  await expect(methods.getByRole("button", { name: "Pay with Paystack" })).toHaveCount(0);
  expect(calls.checkouts).toBe(0);
  await shot(page, info, "checkout-selection-dbt-only-desktop");
  await methods.getByRole("button", { name: "Direct bank transfer" }).click();
  await expect(page.getByText(destination.accountNumber)).toBeVisible();
  expect(calls.checkouts).toBe(1);
  expect(calls.pay).toHaveLength(0);
});

test("neither method: contact-school state, nothing starts", async ({ page }, info) => {
  const calls = await guardian(page, { paystack: false, bankTransfer: false });
  await expect(page.getByText(/No payment method is available online\. Contact the school/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay full balance/ })).toBeDisabled();
  expect(calls.pay).toHaveLength(0);
  expect(calls.checkouts).toBe(0);
  await shot(page, info, "checkout-neither-desktop");
});

test("payment-options failure assumes no method and offers retry", async ({ page }) => {
  const calls = await guardian(page, { optionsStatus: 500 });
  await expect(page.getByText(/Could not check payment methods/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay full balance/ })).toBeDisabled();
  expect(calls.pay).toHaveLength(0);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(page.getByRole("button", { name: /Pay full balance/ })).toBeEnabled();
});

test("partially paid invoice pays the remaining balance / instalment", async ({ page }) => {
  const calls = await guardian(page, { status: "PARTIALLY_PAID", totalPaid: 2250000 });
  await expect(page.getByRole("button", { name: /Pay full balance · ₦22,500\.00/ })).toBeVisible();
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await page.getByRole("region", { name: "Payment methods" })
    .getByRole("button", { name: "Pay with Paystack" }).click();
  await expect(page.getByRole("heading", { name: "Fixture Paystack checkout" })).toBeVisible();
  expect(calls.pay).toHaveLength(1);
  expect(calls.pay[0]).toMatchObject({ returnTo: "portal" });
  expect((calls.pay[0] as { requestId?: string }).requestId).toMatch(/^[0-9a-f-]{36}$/);
});

test("stale balance (409) refreshes figures and keeps the choice open", async ({ page }, info) => {
  const calls = await guardian(page, {
    payResponses: [{ status: 409, json: { error: { code: "STALE_BALANCE", message: "The balance has changed. Review the updated amount." } } }],
  });
  const optionsBefore = calls.options;
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await page.getByRole("region", { name: "Payment methods" })
    .getByRole("button", { name: "Pay with Paystack" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "balance has changed" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Payment methods" })).toBeVisible();
  await expect.poll(() => calls.options).toBeGreaterThan(optionsBefore);
  expect(page.url()).toContain(`/students/${student}`);
  await shot(page, info, "checkout-stale-409-desktop");
});

test("provider failure / ambiguous initiation: no redirect, retry resumes same requestId", async ({ page }, info) => {
  const calls = await guardian(page, {
    payResponses: [{ status: 200, json: { authorizationUrl: "https://evil.example/checkout", reference: "PSK-FIXTURE" } }],
  });
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  const paystack = page.getByRole("region", { name: "Payment methods" })
    .getByRole("button", { name: "Pay with Paystack" });
  await paystack.click();
  await expect(page.getByRole("alert").filter({ hasText: "resume the same payment" })).toBeVisible();
  expect(page.url()).toContain(`/students/${student}`);
  await shot(page, info, "checkout-provider-failure-desktop");
  // Retry is a replay of the same intent: identical requestId, so the
  // server cannot create a second attempt.
  await paystack.click();
  await expect.poll(() => calls.pay.length).toBe(2);
  const ids = calls.pay.map((body) => (body as { requestId?: string }).requestId);
  expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(ids[1]).toBe(ids[0]);
});

test("pending-attempt recovery: 409 GUARDIAN_CHECKOUT_RECOVER verifies existing attempt", async ({ page }) => {
  const calls = await guardian(page, {
    payResponses: [{
      status: 409,
      json: { error: {
        code: "GUARDIAN_CHECKOUT_RECOVER",
        message: "A payment attempt is already in progress.",
        details: { reference: "PSK-FIXTURE", paymentId },
      } },
    }],
  });
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await page.getByRole("region", { name: "Payment methods" })
    .getByRole("button", { name: "Pay with Paystack" }).click();
  // No second checkout: the client verifies the existing reference on the
  // callback page, which reports the server-confirmed outcome.
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  expect(page.url()).toContain("/payments/callback?reference=PSK-FIXTURE");
  expect(calls.pay).toHaveLength(1);
});

test("reload resets selection and starts nothing", async ({ page }) => {
  const calls = await guardian(page);
  await page.getByRole("button", { name: /Pay full balance/ }).click();
  await expect(page.getByRole("region", { name: "Payment methods" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Payment methods" })).toHaveCount(0);
  expect(calls.pay).toHaveLength(0);
  expect(calls.checkouts).toBe(0);
});

test("receipts distinguish received, applied and held funds; download works", async ({ page }) => {
  await guardian(page, {
    receipts: [{
      paymentId, method: "PAYSTACK", amountKobo: 5000000, appliedKobo: 4500000, unappliedKobo: 500000,
      receiptStatus: "ISSUED", receiptNumber: "FX-R-001", receiptAttempts: 1, receiptLastErrorClass: null,
      paidAt: new Date().toISOString(), receiptAvailable: true,
    }, {
      paymentId: instalment, method: "BANK_TRANSFER", amountKobo: 1000000, appliedKobo: 0, unappliedKobo: 1000000,
      receiptStatus: "UNAPPLIED", receiptNumber: null, receiptAttempts: 0, receiptLastErrorClass: null,
      paidAt: new Date().toISOString(), receiptAvailable: false,
    }],
  });
  await expect(page.getByText(/Received ₦50,000\.00 · Applied ₦45,000\.00/)).toBeVisible();
  await expect(page.getByText(/Held for school review ₦5,000\.00/)).toBeVisible();
  await expect(page.getByText("Funds awaiting reconciliation")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download receipt PDF" }).first().click();
  expect((await download).suggestedFilename()).toBe("schoolkit-receipt.pdf");
});

// --- Return route: server verification, never callback params as proof ---

async function callback(page: Page, responses: { status: number; json: unknown }[], query = "?reference=PSK-FIXTURE&trxref=PSK-FIXTURE") {
  await page.context().addCookies([{ name: "sk_portal_session", value: "fixture-only", url: portal }]);
  const queue = [...responses];
  let verifies = 0;
  await page.route("**/api/portal/**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.startsWith("/api/portal/payments/")) {
      verifies += 1;
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      return route.fulfill({ status: next.status, json: next.json as never });
    }
    if (pathname.endsWith("/receipt.pdf")) {
      return route.fulfill({ contentType: "application/pdf", body: "%PDF-1.7 fictional receipt" });
    }
    if (pathname === "/api/portal/me/consent") return route.fulfill({ json: { current: true } });
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  await page.goto(`${portal}/payments/callback${query}`);
  return () => verifies;
}

const payment = (over: Record<string, unknown>) => ({
  id: paymentId, invoiceId: invoice, studentId: student, installmentId: null, amount: 4500000,
  allocatedKobo: 4500000, unappliedKobo: 0, method: "PAYSTACK", status: "SUCCESS", receiptStatus: "ISSUED",
  paidAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  ...over,
});

test("return: verified success shows received/applied and receipt download", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await callback(page, [{ status: 200, json: payment({}) }]);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  await expect(page.getByText("Funds received")).toBeVisible();
  await expect(page.getByText("Applied to invoice")).toBeVisible();
  await shot(page, info, "checkout-success-mobile");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download receipt PDF" }).click();
  expect((await download).suggestedFilename()).toBe("schoolkit-receipt.pdf");
  await expect(page.getByRole("link", { name: "Back to invoice" })).toHaveAttribute("href", new RegExp(student));

  // Receipt still generating: no download offered until ISSUED.
  await callback(page, [{ status: 200, json: payment({ receiptStatus: "PENDING" }) }]);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  await expect(page.getByText(/receipt is still being prepared/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Download receipt PDF" })).toHaveCount(0);
});

test("return: surplus and zero-allocation are funds-received, not applied", async ({ page }, info) => {
  await callback(page, [{ status: 200, json: payment({ amount: 5000000, allocatedKobo: 4500000, unappliedKobo: 500000 }) }]);
  await expect(page.getByRole("heading", { name: "Funds received" })).toBeVisible();
  await expect(page.getByText("Held for school review")).toBeVisible();
  await shot(page, info, "checkout-surplus-desktop");

  await callback(page, [{ status: 200, json: payment({ allocatedKobo: 0, unappliedKobo: 4500000 }) }]);
  await expect(page.getByRole("heading", { name: "Funds received" })).toBeVisible();
  await expect(page.getByText(/invoice balance has not changed/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Download receipt PDF" })).toHaveCount(0);
  await shot(page, info, "checkout-zero-allocation-desktop");
});

test("return: PENDING keeps verifying, FAILED/REVERSED are named, params prove nothing", async ({ page }) => {
  const verifies = await callback(page, [
    { status: 200, json: payment({ status: "PENDING", allocatedKobo: 0 }) },
    { status: 200, json: payment({}) },
  ]);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  expect(verifies()).toBeGreaterThan(1);

  // A success-looking callback URL with a FAILED server answer stays failed.
  await callback(page, [{ status: 200, json: payment({ status: "FAILED", allocatedKobo: 0 }) }],
    "?reference=PSK-FIXTURE&status=success");
  await expect(page.getByRole("heading", { name: "Payment not completed" })).toBeVisible();

  await callback(page, [{ status: 200, json: payment({ status: "REVERSED", allocatedKobo: 0 }) }]);
  await expect(page.getByRole("heading", { name: "Payment reversed" })).toBeVisible();
});

test("return: missing return state and reload re-verify from the server", async ({ page }, info) => {
  await callback(page, [{ status: 200, json: payment({}) }], "");
  await expect(page.getByText(/could not find the payment to confirm/)).toBeVisible();
  await expect(page.getByText(/do not pay again/)).toBeVisible();
  await shot(page, info, "checkout-missing-return-desktop");

  const verifies = await callback(page, [{ status: 200, json: payment({}) }]);
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  const before = verifies();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Payment successful" })).toBeVisible();
  expect(verifies()).toBeGreaterThan(before);
});

// --- Public capability page: availability + expired/revoked (existing DTO) ---

async function publicPage(page: Page, body: unknown, status = 200) {
  const token = `${invoice}.${"a".repeat(43)}`;
  await page.route(`**/api/public-pay/${token}**`, (route) =>
    route.fulfill({ status, json: body as never }));
  await page.goto(`${portal}/pay/${token}`);
}

const publicBody = (paystack: boolean, bankTransfer: boolean) => ({
  schoolName: school, studentDisplayName: "Ada F.", termLabel: "First term",
  invoiceState: "PAYABLE", expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  openCheckout: null, supersededCheckout: null, claims: [],
  targets: [{ installmentId: null, label: "Whole invoice", payableKobo: 4500000 }],
  methods: {
    bankTransfer: { available: bankTransfer },
    paystack: paystack
      ? { available: true, url: "https://paystack.com/pay/fictional" }
      : { available: false, url: null },
  },
});

test("public link: expired/revoked, neither, and DBT-only states", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await publicPage(page, { error: { code: "PAYMENT_LINK_EXPIRED", message: "expired" } }, 410);
  await expect(page.getByText(/expired or been revoked/)).toBeVisible();
  await shot(page, info, "checkout-public-expired-mobile");

  await publicPage(page, publicBody(false, false));
  await expect(page.getByRole("heading", { name: "No payment method is available" })).toBeVisible();
  await expect(page.getByText(/Please contact the school for how to pay/)).toBeVisible();
  await shot(page, info, "checkout-public-neither-mobile");

  await publicPage(page, publicBody(false, true));
  await expect(page.getByRole("button", { name: /Direct bank transfer/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pay online with Paystack/ })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Pay with Paystack" })).toHaveCount(0);
  await shot(page, info, "checkout-public-dbt-only-mobile");
});
