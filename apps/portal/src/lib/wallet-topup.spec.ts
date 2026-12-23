import { describe, expect, it } from "vitest";

import { walletAmountToKobo, walletCta } from "./wallet-topup";

describe("walletAmountToKobo", () => {
  it("parses whole and fractional naira exactly", () => {
    expect(walletAmountToKobo("5000")).toBe(500_000);
    expect(walletAmountToKobo("5,000.50")).toBe(500_050);
    expect(walletAmountToKobo("₦1,200")).toBe(120_000);
    expect(walletAmountToKobo("1")).toBe(100);
    expect(walletAmountToKobo("0.01")).toBeNull(); // below the ₦1 minimum
    expect(walletAmountToKobo("0")).toBeNull();
    expect(walletAmountToKobo("")).toBeNull();
    expect(walletAmountToKobo("abc")).toBeNull();
    expect(walletAmountToKobo("10.999")).toBeNull();
    expect(walletAmountToKobo("-500")).toBeNull();
  });
});

describe("walletCta", () => {
  const base = { enabled: true, topUpAvailable: true, balanceKobo: 0, paymentPreference: "PARENT_CHOOSES" as const };

  it("wallet on, parent chooses: visible, can top up, not primary", () => {
    expect(walletCta(base, false)).toMatchObject({ visible: true, canTopUp: true, walletPrimary: false, preferenceNote: null });
  });

  it("wallet-first makes the wallet primary and says invoice stays available", () => {
    const cta = walletCta({ ...base, paymentPreference: "WALLET_FIRST" }, false);
    expect(cta.walletPrimary).toBe(true);
    expect(cta.preferenceNote).toMatch(/wallet first/);
    expect(cta.preferenceNote).toMatch(/pay an invoice directly/);
  });

  it("invoice-first keeps wallet secondary", () => {
    const cta = walletCta({ ...base, paymentPreference: "INVOICE_FIRST" }, false);
    expect(cta.walletPrimary).toBe(false);
    expect(cta.canTopUp).toBe(true);
    expect(cta.preferenceNote).toMatch(/pay invoices first/);
  });

  it("wallet off with nothing held: hidden entirely", () => {
    expect(walletCta({ ...base, enabled: false, topUpAvailable: false }, false).visible).toBe(false);
  });

  it("wallet off with money held: visible, no top-up form", () => {
    const cta = walletCta({ ...base, enabled: false, topUpAvailable: false, balanceKobo: 500_000 }, true);
    expect(cta.visible).toBe(true);
    expect(cta.canTopUp).toBe(false);
    expect(cta.preferenceNote).toMatch(/switched off/);
  });

  it("enabled but Paystack unavailable: visible, no top-up form", () => {
    expect(walletCta({ ...base, topUpAvailable: false }, false)).toMatchObject({ visible: true, canTopUp: false });
  });
});
