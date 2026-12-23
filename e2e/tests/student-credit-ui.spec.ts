import { expect, test, type Page } from "@playwright/test";

// Bursary + parent student-credit UI (docs/modules/student-credit.md §6),
// mocked API with fictional data — the ledger maths itself is covered by
// the API specs; here we prove rendering, flag-off reachability, the
// adjust gate, request shapes and phone widths.

const web = "http://localhost:3001";
const portal = "http://localhost:3002";
const studentA = "10000000-0000-4000-8000-0000000000a1";
const studentB = "10000000-0000-4000-8000-0000000000b2";
const invoiceId = "10000000-0000-4000-8000-0000000000c3";
const paymentId = "10000000-0000-4000-8000-0000000000d4";
const schoolId = "10000000-0000-4000-8000-0000000000e5";
const now = "2026-12-20T10:00:00.000Z";

const rowA = {
  studentId: studentA, name: "Ada Fixture", admissionNumber: "VF-001",
  className: "JSS1 A", currentTermState: "PARTIAL",
  currentInvoices: [{
    invoiceId, termName: "Second Term", academicYearLabel: "2026/2027",
    status: "PARTIALLY_PAID", supplementary: false, totalDueKobo: 12_000_000,
    totalPaidKobo: 7_000_000, balanceKobo: 5_000_000, dueDate: "2027-01-15",
    pendingBankTransferClaims: 0,
  }],
  arrears: [], outstandingKobo: 5_000_000, hasOpenInvoices: true,
};
const rowB = {
  studentId: studentB, name: "Bola Fixture", admissionNumber: "VF-002",
  className: "JSS1 A", currentTermState: "NO_INVOICE",
  currentInvoices: [], arrears: [], outstandingKobo: 0, hasOpenInvoices: false,
};

interface CreditState {
  enabled: boolean;
  canAdjust: boolean;
  canConfigureWallet?: boolean;
  paymentPreference?: string;
  balanceKobo: number;
  entries: Record<string, unknown>[];
  unappliedKobo: number;
  autoApply: string;
}

function entry(kind: string, amountKobo: number, extra: Record<string, unknown> = {}) {
  return {
    id: `20000000-0000-4000-8000-${String(Math.abs(amountKobo)).padStart(12, "0")}`,
    studentId: studentA, kind, amountKobo, sourcePaymentId: null,
    sourceInvoiceId: null, targetInvoiceId: null, reversesEntryId: null,
    reference: `fixture-${kind}`, reason: "Fixture reason", createdBy: null,
    createdAt: now, ...extra,
  };
}

async function staff(page: Page, state: CreditState, role = "bursar") {
  const requests: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const permissions = [
    "payment.read", "payment.record", "student-credit.adjust",
    "finance.dashboard.read", "invoice.read",
  ];
  await page.context().addCookies([{ name: "sk_session", value: "fixture-only", url: web }]);
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const body = method === "GET" ? {} : ((request.postDataJSON() ?? {}) as Record<string, unknown>);
    if (path === "/api/v1/auth/me") return route.fulfill({ json: {
      user: { id: studentB, firstName: "Fixture", lastName: "Bursar", email: "fixture@example.test", tourCompletedAt: now },
      school: { id: schoolId, name: "Fixture School", status: "ACTIVE", onboardingStep: 5 },
      roles: [{ key: role, name: role, permissions }], permissions,
    } });
    if (path === "/api/v1/schools/me") return route.fulfill({ json: {
      id: schoolId, name: "Fixture School", status: "ACTIVE",
      paystackSubaccountCode: null, paystackPaymentsEnabled: false,
      email: "fixture@example.test", phone: null,
    } });
    if (path === "/api/v1/schools/me/paystack-setup-request") {
      return route.fulfill({ json: null });
    }
    if (path === "/api/v1/student-credit/config") {
      if (method === "PATCH") {
        requests.push({ method, path, body });
        if (body.autoApply !== undefined) state.autoApply = String(body.autoApply);
        if (body.enabled !== undefined) state.enabled = Boolean(body.enabled);
        if (body.paymentPreference !== undefined) {
          state.paymentPreference = String(body.paymentPreference);
        }
      }
      return route.fulfill({ json: {
        enabled: state.enabled, schoolEnabled: state.enabled, platformDisabled: false,
        paymentPreference: state.paymentPreference ?? "INVOICE_FIRST",
        autoApply: state.autoApply,
        canAdjust: state.canAdjust,
        canConfigureWallet: state.canConfigureWallet ?? false,
        hasCreditEntries: state.entries.length > 0,
      } });
    }
    if (path === "/api/v1/finance/student-balances") {
      const q = new URL(request.url()).searchParams.get("q") ?? "";
      const data = [rowA, rowB].filter((row) =>
        `${row.name} ${row.admissionNumber}`.toLowerCase().includes(q.toLowerCase()));
      return route.fulfill({ json: { currentTerm: null, total: data.length, page: 1, limit: 10, data } });
    }
    if (path === `/api/v1/student-credit/students/${studentA}` && method === "GET") {
      return route.fulfill({ json: {
        studentId: studentA, balanceKobo: state.balanceKobo,
        enabled: state.enabled, autoApply: state.autoApply,
        canAdjust: state.canAdjust, entries: state.entries,
      } });
    }
    if (path === "/api/v1/payments") {
      return route.fulfill({ json: {
        data: state.unappliedKobo > 0 ? [{
          id: paymentId, schoolId, invoiceId, studentId: studentA,
          amount: 15_000_000, method: "BANK_TRANSFER", status: "SUCCESS",
          paystackReference: null, reference: "BANK-FIXTURE",
          receiptNumber: "VF-R-001", receiptUrl: null, recordedBy: null,
          paidAt: now, createdAt: now, updatedAt: now,
          allocatedKobo: 12_000_000, unappliedKobo: state.unappliedKobo,
        }] : [],
        total: state.unappliedKobo > 0 ? 1 : 0, page: 1, limit: 50,
      } });
    }
    if (path.startsWith("/api/v1/student-credit/") && method === "POST") {
      requests.push({ method, path, body });
      const amount = Number(body.amountKobo ?? 0);
      const apply = (kind: string, signed: number, extra: Record<string, unknown> = {}) => {
        state.balanceKobo += signed;
        const created = entry(kind, signed, extra);
        state.entries = [created, ...state.entries];
        return created;
      };
      if (path.endsWith("/grant")) {
        state.unappliedKobo -= amount;
        const created = apply("GRANT", amount, { sourcePaymentId: paymentId });
        return route.fulfill({ status: 201, json: { entry: created, balanceKobo: state.balanceKobo, replayed: false } });
      }
      if (path.endsWith("/apply")) {
        const created = apply("APPLY", -amount, { targetInvoiceId: invoiceId });
        return route.fulfill({ status: 201, json: {
          entry: created, balanceKobo: state.balanceKobo, replayed: false,
          appliedKobo: amount, invoiceTotalPaid: 7_000_000 + amount,
          invoiceStatus: "PARTIALLY_PAID",
        } });
      }
      if (path.endsWith("/manual-grant")) {
        const created = apply("MANUAL_GRANT", amount);
        return route.fulfill({ status: 201, json: { entry: created, balanceKobo: state.balanceKobo, replayed: false } });
      }
      if (path.endsWith("/adjust")) {
        const created = apply("MANUAL_ADJUST", amount);
        return route.fulfill({ status: 201, json: { entry: created, balanceKobo: state.balanceKobo, replayed: false } });
      }
      if (path.endsWith("/refund-out")) {
        const created = apply("REFUND_OUT", -amount);
        return route.fulfill({ status: 201, json: { entry: created, balanceKobo: state.balanceKobo, replayed: false } });
      }
      if (path === "/api/v1/student-credit/wrong-account") {
        const out = apply("WRONG_ACCOUNT_OUT", -amount);
        return route.fulfill({ status: 201, json: {
          outEntry: out, inEntry: { ...out, studentId: studentB, kind: "WRONG_ACCOUNT_IN", amountKobo: amount },
          grantEntry: null, sourceBalanceKobo: state.balanceKobo,
          targetBalanceKobo: amount, replayed: false,
        } });
      }
      if (path.includes("/reverse")) {
        const created = apply("REVERSE_APPLY", 1_000_000);
        return route.fulfill({ status: 201, json: { entry: created, balanceKobo: state.balanceKobo, replayed: false } });
      }
    }
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "Unavailable in this fixture" } } });
  });
  return requests;
}

async function openStudent(page: Page) {
  await page.goto(`${web}/staff/finance/student-credit`);
  await expect(page.getByRole("heading", { name: "Student wallet", level: 1 })).toBeVisible();
  await page.getByLabel(/Student name or admission number/).fill("Ada");
  await page.getByRole("button", { name: /Ada Fixture/ }).click();
  await expect(page.getByRole("heading", { name: "Ada Fixture" })).toBeVisible();
}

for (const width of [360, 390, 1440]) {
  test(`bursary grant and apply flow at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 950 });
    const state: CreditState = {
      enabled: true, canAdjust: true, balanceKobo: 2_000_000,
      entries: [entry("GRANT", 2_000_000)], unappliedKobo: 3_000_000, autoApply: "OFF",
    };
    const requests = await staff(page, state);
    await openStudent(page);
    await expect(page.getByRole("link", { name: "Student wallet", exact: true })).toBeVisible();
    await expect(page.getByText("₦20,000.00").first()).toBeVisible();
    await expect(page.getByText("Overpayment held in wallet")).toBeVisible();
    await expect(page.getByText(/₦30,000\.00 unapplied/)).toBeVisible();
    await info.attach(`bursary-credit-${width}`, {
      body: await page.screenshot({ fullPage: true }), contentType: "image/png",
    });
    const overflow = await page.evaluate(() =>
      document.documentElement.scrollWidth > innerWidth + 1);
    expect(overflow, `no horizontal overflow at ${width}px`).toBe(false);

    // Grant the unapplied remainder as credit.
    await page.getByRole("button", { name: "Hold as credit" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: /Confirm — hold unapplied/ }).click();
    await expect(page.getByText(/held as credit for Ada Fixture/)).toBeVisible();
    expect(requests.at(-1)).toMatchObject({
      path: `/api/v1/student-credit/students/${studentA}/grant`,
      body: { paymentId, amountKobo: 3_000_000 },
    });
    expect(String(requests.at(-1)?.body.reference)).toMatch(/^ui-grant:/);

    // Apply part of the credit to the open invoice.
    await page.getByRole("button", { name: "Apply credit to an invoice" }).click();
    await page.getByLabel("Amount (₦)").fill("10000");
    await page.getByRole("button", { name: /Confirm — apply credit/ }).click();
    await expect(page.getByText(/of credit applied for Ada Fixture/)).toBeVisible();
    expect(requests.at(-1)).toMatchObject({
      path: `/api/v1/student-credit/students/${studentA}/apply`,
      body: { invoiceId, amountKobo: 1_000_000 },
    });
  });
}

test("bursary adjust, refund-out, wrong-account and auto-apply config", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 950 });
  const state: CreditState = {
    enabled: true, canAdjust: true, balanceKobo: 4_000_000,
    entries: [entry("GRANT", 4_000_000)], unappliedKobo: 0, autoApply: "OFF",
  };
  const requests = await staff(page, state);
  await openStudent(page);

  await page.getByRole("button", { name: "Add credit manually" }).click();
  await page.getByLabel("Amount (₦)").fill("5000");
  await page.getByLabel("Reason").fill("Sibling discount agreed with bursary");
  await page.getByRole("button", { name: /Confirm — add credit/ }).click();
  await expect(page.getByText(/credit added for Ada Fixture/)).toBeVisible();

  await page.getByRole("button", { name: "Adjust balance" }).click();
  await page.getByLabel("Adjustment").selectOption("remove");
  await page.getByLabel("Amount (₦)").fill("1000");
  await page.getByLabel("Reason").fill("Correcting a duplicate grant");
  await page.getByRole("button", { name: /Confirm — adjust/ }).click();
  await expect(page.getByText(/Credit reduced by/)).toBeVisible();
  expect(requests.at(-1)?.body.amountKobo).toBe(-100_000);

  await page.getByRole("button", { name: "Move to another student" }).click();
  await page.getByLabel(/Student the money was meant for/).fill("Bola");
  await page.getByRole("button", { name: /Bola Fixture/ }).click();
  await page.getByLabel("Amount (₦)").fill("20000");
  await page.getByLabel("Payer evidence").fill("Bank reference BANK-FIXTURE, receipt VF-R-001");
  await page.getByLabel("Reason").fill("Parent paid for the wrong child");
  await page.getByRole("button", { name: /Confirm — move credit/ }).click();
  await expect(page.getByText(/moved from Ada Fixture to Bola Fixture/)).toBeVisible();
  expect(requests.at(-1)).toMatchObject({
    path: "/api/v1/student-credit/wrong-account",
    body: { sourceStudentId: studentA, targetStudentId: studentB, amountKobo: 2_000_000 },
  });

  await page.getByRole("button", { name: "Refund credit to payer" }).click();
  await page.getByLabel("Amount (₦)").fill("4000");
  await page.getByLabel("Reason").fill("Family leaving the school");
  await page.getByRole("button", { name: /Confirm — refund/ }).click();
  await expect(page.getByText(/recorded as refunded to the payer/)).toBeVisible();

  await page.getByLabel(/When a new invoice is issued/).selectOption("OLDEST_ARREARS_FIRST");
  await page.getByRole("button", { name: "Save auto-apply setting" }).click();
  await expect(page.getByText(/Auto-apply saved/)).toBeVisible();
  expect(requests.at(-1)).toMatchObject({
    method: "PATCH", path: "/api/v1/student-credit/config",
    body: { autoApply: "OLDEST_ARREARS_FIRST" },
  });
});

test("flag off with no entries: wallet discoverable, bursar told to ask owner/admin, no forms", async ({ page }) => {
  const state: CreditState = {
    enabled: false, canAdjust: true, balanceKobo: 0, entries: [],
    unappliedKobo: 0, autoApply: "OFF",
  };
  await staff(page, state);
  await page.goto(`${web}/staff/finance/student-credit`);
  await expect(page.getByText(/Student wallets are switched off for this school/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Student wallet", exact: true })).toBeVisible();
  await expect(page.getByText(/Ask an owner or admin to turn student wallets on/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Apply credit|Add credit|Refund/ })).toHaveCount(0);
  await expect(page.getByLabel(/Student name or admission number/)).toHaveCount(0);
});

test("owner turns wallet on in payment settings; banner shows once and dismisses", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 950 });
  const state: CreditState = {
    enabled: false, canAdjust: true, canConfigureWallet: true, balanceKobo: 0,
    entries: [], unappliedKobo: 0, autoApply: "OFF",
  };
  const requests = await staff(page, state, "owner");
  await page.goto(`${web}/staff/settings/finance/payments`);
  const banner = page.getByRole("region", { name: "New: student wallet" });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link", { name: /Read what's new/ })).toBeVisible();
  await banner.getByRole("button", { name: "Dismiss student wallet announcement" }).click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "New: student wallet" })).toHaveCount(0);

  const card = page.getByRole("region", { name: "Student wallet settings" });
  await expect(card.getByRole("switch", { name: "Use student wallets" })).toHaveAttribute("aria-checked", "false");
  await card.getByRole("switch", { name: "Use student wallets" }).click();
  await card.getByLabel(/Parent chooses/).check();
  await info.attach("student-wallet-settings-390", {
    body: await page.screenshot({ fullPage: true }), contentType: "image/png",
  });
  const overflow = await page.evaluate(() =>
    document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow, "no horizontal overflow at 390px").toBe(false);
  await card.getByRole("button", { name: "Save student wallet settings" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "Confirm and save" }).click();
  await expect(page.getByText("Student wallet is on for your school.")).toBeVisible();
  expect(requests.at(-1)).toMatchObject({
    method: "PATCH", path: "/api/v1/student-credit/config",
    body: { enabled: true, paymentPreference: "PARENT_CHOOSES", autoApply: "OFF" },
  });
});

test("flag off with entries and adjust switched off: ledger visible, mutations hidden", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 950 });
  const state: CreditState = {
    enabled: false, canAdjust: false, balanceKobo: 2_000_000,
    entries: [entry("GRANT", 2_000_000)], unappliedKobo: 3_000_000, autoApply: "OFF",
  };
  await staff(page, state);
  await openStudent(page);
  await expect(page.getByText(/no new credit can be added or applied/)).toBeVisible();
  await expect(page.getByText("Overpayment held in wallet")).toBeVisible();
  await expect(page.getByText(/switched off for your role/)).toBeVisible();
  for (const name of [
    "Apply credit to an invoice", "Add credit manually", "Adjust balance",
    "Move to another student", "Refund credit to payer", "Hold as credit",
    "Reverse this entry",
  ]) {
    await expect(page.getByRole("button", { name })).toHaveCount(0);
  }
});

test("parent sees the credit card from creditBalanceKobo; absent without it", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 950 });
  let withCredit = true;
  await page.context().addCookies([{ name: "sk_portal_session", value: "fixture-only", url: portal }]);
  await page.route("**/api/portal/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/portal/students/${studentA}`) return route.fulfill({ json: {
      id: studentA, firstName: "Ada", lastName: "Fixture", admissionNumber: "VF-001",
      currentEnrollment: null,
    } });
    if (path === "/api/portal/school") return route.fulfill({ json: { name: "Fixture School", logoUrl: null, phone: null } });
    if (path === "/api/portal/me/consent") return route.fulfill({ json: { current: true } });
    if (path === `/api/portal/students/${studentA}/invoices`) return route.fulfill({ json: {
      data: [{
        id: invoiceId, studentId: studentA,
        term: { id: studentB, name: "Second Term", sequence: 2 },
        supplementary: false, totalAmount: 12_000_000, totalDiscount: 0,
        totalDue: 12_000_000, totalPaid: 8_000_000, status: "PARTIALLY_PAID",
        items: [], dueDate: null, issuedAt: now, createdAt: now, updatedAt: now,
      }],
      ...(withCredit ? {
        creditBalanceKobo: 3_000_000,
        creditEntries: [
          { id: "e2", kind: "APPLY", amountKobo: -1_000_000, targetInvoiceId: invoiceId, createdAt: now },
          { id: "e1", kind: "GRANT", amountKobo: 4_000_000, targetInvoiceId: null, createdAt: now },
        ],
      } : {}),
    } });
    return route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } });
  });
  await page.goto(`${portal}/students/${studentA}`);
  const card = page.getByRole("region", { name: "Student wallet for Ada" });
  await expect(card).toBeVisible();
  await expect(card.getByText("₦30,000.00")).toBeVisible();
  await expect(card.getByText("Applied to Second Term invoice")).toBeVisible();
  await expect(card.getByText("−₦10,000.00")).toBeVisible();
  await expect(card.getByText("Overpayment held in wallet")).toBeVisible();
  await info.attach("parent-credit-card-390", {
    body: await page.screenshot({ fullPage: true }), contentType: "image/png",
  });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  expect(overflow).toBe(false);

  withCredit = false;
  await page.reload();
  await expect(page.getByRole("heading", { name: "Fees and invoices" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Student wallet for Ada" })).toHaveCount(0);
});
