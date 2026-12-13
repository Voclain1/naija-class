import { describe, expect, it, vi } from "vitest";

import type { PublicPaymentLinkCreatedDto, PublicPaymentLinkDto } from "@school-kit/types";

import {
  createdSchoolKitPayUrl,
  isSchoolKitPayUrl,
  legacyPaymentRequestStatusLabel,
  publicPaymentLinkListRow,
  publicPaymentLinkShareText,
  resolveCreatedSchoolKitPaymentLink,
} from "./shareable-payment-link";

// Fictional data only.
const SCHOOLKIT_URL = "https://portal.schoolkit.example/pay/fictional-token-123";
const created = (url = SCHOOLKIT_URL): PublicPaymentLinkCreatedDto => ({
  id: "11111111-1111-4111-8111-111111111111",
  url,
  token: "fictional-token-123",
  installmentId: null,
  expiresAt: "2099-01-01T00:00:00.000Z",
});

describe("isSchoolKitPayUrl", () => {
  it("accepts an https SchoolKit /pay/... URL", () => {
    expect(isSchoolKitPayUrl(SCHOOLKIT_URL)).toBe(true);
    expect(isSchoolKitPayUrl("https://demo.schoolkit.example/pay/abc")).toBe(true);
  });

  it("accepts loopback http, which is where local dev and CI create links", () => {
    expect(isSchoolKitPayUrl("http://localhost:3002/pay/abc")).toBe(true);
    expect(isSchoolKitPayUrl("http://demo.localhost:3002/parents/pay/abc")).toBe(true);
    expect(isSchoolKitPayUrl("http://127.0.0.1:3002/pay/abc")).toBe(true);
  });

  it("rejects provider-hosted and non-checkout URLs", () => {
    expect(isSchoolKitPayUrl("https://paystack.com/pay/PRQ_fictional")).toBe(false);
    expect(isSchoolKitPayUrl("https://checkout.paystack.com/abc")).toBe(false);
    expect(isSchoolKitPayUrl("https://portal.schoolkit.example/invoices/1")).toBe(false);
    expect(isSchoolKitPayUrl("https://portal.schoolkit.example/pay/")).toBe(false);
    expect(isSchoolKitPayUrl("http://portal.schoolkit.example/pay/abc")).toBe(false);
    expect(isSchoolKitPayUrl("not a url")).toBe(false);
    expect(isSchoolKitPayUrl(null)).toBe(false);
    expect(isSchoolKitPayUrl(undefined)).toBe(false);
  });
});

describe("createdSchoolKitPayUrl — shown only at creation", () => {
  it("returns the SchoolKit URL from a freshly created link", () => {
    expect(createdSchoolKitPayUrl(created())).toBe(SCHOOLKIT_URL);
  });

  it("never returns a legacy provider URL as the share link", () => {
    expect(createdSchoolKitPayUrl(created("https://paystack.com/pay/PRQ_fictional"))).toBeNull();
  });

  it("never returns an expired or malformed-expiry link", () => {
    expect(createdSchoolKitPayUrl({ ...created(), expiresAt: "2000-01-01T00:00:00Z" })).toBeNull();
    expect(createdSchoolKitPayUrl({ ...created(), expiresAt: "not a date" })).toBeNull();
    expect(createdSchoolKitPayUrl(null)).toBeNull();
    expect(createdSchoolKitPayUrl(undefined)).toBeNull();
  });
});

describe("resolveCreatedSchoolKitPaymentLink — debtor/WhatsApp creation flow", () => {
  it("creates a new canonical link and resolves its SchoolKit URL", async () => {
    const create = vi.fn(async () => created());
    await expect(resolveCreatedSchoolKitPaymentLink(create)).resolves.toBe(SCHOOLKIT_URL);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("each share creates a new link — a lost URL is reissued, not recovered", async () => {
    let n = 0;
    const create = vi.fn(async () => created(`https://portal.schoolkit.example/pay/token-${++n}`));
    await expect(resolveCreatedSchoolKitPaymentLink(create)).resolves.toContain("token-1");
    await expect(resolveCreatedSchoolKitPaymentLink(create)).resolves.toContain("token-2");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("resolves to null — never rejects — when creation fails (403, network)", async () => {
    const failing = async (): Promise<PublicPaymentLinkCreatedDto> => {
      throw new Error("403 FORBIDDEN");
    };
    await expect(resolveCreatedSchoolKitPaymentLink(failing)).resolves.toBeNull();
  });

  it("resolves to null if creation returns a provider URL", async () => {
    await expect(
      resolveCreatedSchoolKitPaymentLink(async () => created("https://paystack.com/pay/PRQ_fictional")),
    ).resolves.toBeNull();
  });

  it("resolves to null after the timeout when creation hangs", async () => {
    const hanging = () => new Promise<PublicPaymentLinkCreatedDto>(() => undefined);
    const started = Date.now();
    await expect(resolveCreatedSchoolKitPaymentLink(hanging, 50)).resolves.toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("publicPaymentLinkShareText — copy/WhatsApp text", () => {
  it("contains the SchoolKit URL and never a Paystack URL", () => {
    const text = publicPaymentLinkShareText(created());
    expect(text).toContain(SCHOOLKIT_URL);
    expect(text).not.toContain("paystack");
  });

  it("is null for a provider URL, so nothing provider-hosted is shared", () => {
    expect(publicPaymentLinkShareText(created("https://paystack.com/pay/PRQ_fictional"))).toBeNull();
  });
});

describe("publicPaymentLinkListRow — listing is metadata only", () => {
  const listed: PublicPaymentLinkDto = {
    id: "22222222-2222-4222-8222-222222222222",
    installmentId: "33333333-3333-4333-8333-333333333333",
    status: "ACTIVE",
    createdAt: "2026-12-01T09:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    revokedAt: null,
    lastUsedAt: null,
  };
  const label = (id: string | null) => (id ? "Instalment 2" : "Whole invoice");

  it("shows target, status and expiry with no URL or token to reconstruct", () => {
    const row = publicPaymentLinkListRow(listed, label, Date.parse("2026-12-02T00:00:00Z"));
    expect(row).toMatchObject({ id: listed.id, targetLabel: "Instalment 2", statusLabel: "active", revocable: true });
    expect(row).not.toHaveProperty("url");
    expect(row).not.toHaveProperty("token");
    expect(JSON.stringify(row)).not.toContain("/pay/");
  });

  it("marks an active-but-past-expiry link expired and not revocable", () => {
    const row = publicPaymentLinkListRow(
      { ...listed, expiresAt: "2026-12-01T00:00:00.000Z" },
      label,
      Date.parse("2026-12-02T00:00:00Z"),
    );
    expect(row.statusLabel).toBe("expired");
    expect(row.revocable).toBe(false);
  });

  it("keeps revoked links listed as revoked, keyed by explicit id for revoke", () => {
    const row = publicPaymentLinkListRow(
      { ...listed, status: "REVOKED", revokedAt: "2026-12-01T10:00:00.000Z" },
      label,
    );
    expect(row.id).toBe(listed.id);
    expect(row.statusLabel).toBe("revoked");
    expect(row.revocable).toBe(false);
  });
});

describe("legacyPaymentRequestStatusLabel — legacy is management, not sharing", () => {
  it("labels a live legacy request as legacy and points sharing at SchoolKit links", () => {
    const label = legacyPaymentRequestStatusLabel({
      state: "LIVE",
      id: "legacy-1",
      url: "https://paystack.com/pay/PRQ_fictional",
      amount: 4_500_000,
      currency: "NGN",
      schoolName: "Demo Academy",
      studentLabel: "Fictional Student",
      createdAt: "2026-09-13T00:00:00.000Z",
    });
    expect(label).toContain("legacy");
    expect(label).toContain("SchoolKit payment link");
    expect(label).not.toContain("paystack.com");
    expect(label).not.toContain("PRQ_fictional");
  });

  it("does not offer legacy creation when none exists", () => {
    expect(legacyPaymentRequestStatusLabel({ state: "NOT_CREATED" })).toContain("No legacy");
    expect(legacyPaymentRequestStatusLabel({ state: "CONNECT_PAYSTACK" })).toContain(
      "SchoolKit payment links can still be created",
    );
  });
});
