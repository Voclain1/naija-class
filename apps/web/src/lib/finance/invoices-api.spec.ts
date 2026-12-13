import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api-client", () => ({
  apiFetch: vi.fn(async () => ({})),
  apiFetchResponse: vi.fn(async () => new Response()),
}));
vi.mock("../file-download", () => ({
  saveResponseAsFile: vi.fn(async () => undefined),
}));

import { apiFetch } from "../api-client";
import {
  archiveLegacyPaymentRequest,
  createPublicPaymentLink,
  getLegacyPaymentRequest,
  listPublicPaymentLinks,
  revokePublicPaymentLink,
} from "./invoices-api";

// Checkout 2.0 staff payment links (docs/checkout-v2-api.md): canonical
// public-link create/list/revoke is the sharing path; the legacy
// payment-link endpoints only manage previously issued provider requests.
// Fictional ids only.
const apiFetchMock = vi.mocked(apiFetch);
const INVOICE = "11111111-1111-4111-8111-111111111111";
const INSTALMENT = "22222222-2222-4222-8222-222222222222";
const LINK = "33333333-3333-4333-8333-333333333333";

beforeEach(() => {
  apiFetchMock.mockClear();
});

describe("canonical public payment links", () => {
  it("creates a whole-invoice link via POST public-links", async () => {
    await createPublicPaymentLink(INVOICE);
    expect(apiFetchMock).toHaveBeenCalledWith(`/finance/invoices/${INVOICE}/public-links`, {
      method: "POST",
      body: {},
    });
  });

  it("creates an instalment-scoped link with installmentId and validity", async () => {
    await createPublicPaymentLink(INVOICE, { installmentId: INSTALMENT, validityDays: 7 });
    expect(apiFetchMock).toHaveBeenCalledWith(`/finance/invoices/${INVOICE}/public-links`, {
      method: "POST",
      body: { installmentId: INSTALMENT, validityDays: 7 },
    });
  });

  it("lists link metadata via GET public-links", async () => {
    await listPublicPaymentLinks(INVOICE);
    expect(apiFetchMock).toHaveBeenCalledWith(`/finance/invoices/${INVOICE}/public-links`, {
      method: "GET",
    });
  });

  it("revokes by explicit link id", async () => {
    await revokePublicPaymentLink(LINK);
    expect(apiFetchMock).toHaveBeenCalledWith(`/finance/public-links/${LINK}/revoke`, {
      method: "POST",
    });
  });
});

describe("legacy provider payment requests", () => {
  it("reads and archives legacy requests on the legacy routes only", async () => {
    await getLegacyPaymentRequest(INVOICE);
    expect(apiFetchMock).toHaveBeenLastCalledWith(`/invoices/${INVOICE}/payment-link`, {
      method: "GET",
    });
    await archiveLegacyPaymentRequest(INVOICE, INSTALMENT);
    expect(apiFetchMock).toHaveBeenLastCalledWith(
      `/invoices/${INVOICE}/installments/${INSTALMENT}/payment-link/archive`,
      { method: "POST" },
    );
  });

  it("exposes no legacy create in this module's sharing surface", async () => {
    const mod = await import("./invoices-api");
    expect(mod).not.toHaveProperty("createPaymentLink");
    expect(mod).not.toHaveProperty("getPaymentLink");
    expect(mod).not.toHaveProperty("archivePaymentLink");
  });
});
