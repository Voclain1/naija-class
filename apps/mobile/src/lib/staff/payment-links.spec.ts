import { describe, expect, it } from "vitest";

import type { PublicPaymentLinkCreatedDto, PublicPaymentLinkDto } from "@school-kit/types";

import {
  createdSchoolKitPayUrl,
  isSchoolKitPayUrl,
  publicPaymentLinkListRow,
  publicPaymentLinkShareMessage,
} from "./payment-links";

// Fictional data only.
const SCHOOLKIT_URL = "https://portal.schoolkit.example/pay/fictional-token-123";
const created = (url = SCHOOLKIT_URL): PublicPaymentLinkCreatedDto => ({
  id: "11111111-1111-4111-8111-111111111111",
  url,
  token: "fictional-token-123",
  installmentId: null,
  expiresAt: "2099-01-01T00:00:00.000Z",
});

describe("staff payment links — canonical SchoolKit sharing only", () => {
  it("accepts a SchoolKit /pay/... URL and rejects provider URLs", () => {
    expect(isSchoolKitPayUrl(SCHOOLKIT_URL)).toBe(true);
    // Local dev and CI create links on loopback http (PORTAL_BASE_URL).
    expect(isSchoolKitPayUrl("http://localhost:3002/pay/abc")).toBe(true);
    expect(isSchoolKitPayUrl("http://demo.localhost:3002/parents/pay/abc")).toBe(true);
    expect(isSchoolKitPayUrl("http://portal.schoolkit.example/pay/abc")).toBe(false);
    expect(isSchoolKitPayUrl("https://paystack.com/pay/PRQ_fictional")).toBe(false);
    expect(isSchoolKitPayUrl("https://checkout.paystack.com/abc")).toBe(false);
    expect(isSchoolKitPayUrl("https://portal.schoolkit.example/pay/")).toBe(false);
  });

  it("shows the created URL once at creation and never a provider URL", () => {
    expect(createdSchoolKitPayUrl(created())).toBe(SCHOOLKIT_URL);
    expect(createdSchoolKitPayUrl(created("https://paystack.com/pay/PRQ_fictional"))).toBeNull();
    expect(createdSchoolKitPayUrl({ ...created(), expiresAt: "2000-01-01T00:00:00Z" })).toBeNull();
  });

  it("WhatsApp/share text contains the SchoolKit URL, not Paystack", () => {
    const message = publicPaymentLinkShareMessage({
      schoolName: "Demo Academy",
      studentName: "Fictional Student",
      created: created(),
    });
    expect(message).toContain(SCHOOLKIT_URL);
    expect(message).not.toContain("paystack");
    expect(
      publicPaymentLinkShareMessage({
        schoolName: "Demo Academy",
        studentName: "Fictional Student",
        created: created("https://paystack.com/pay/PRQ_fictional"),
      }),
    ).toBeNull();
  });

  it("listing is metadata only — no URL reconstruction, revoke by explicit id", () => {
    const listed: PublicPaymentLinkDto = {
      id: "22222222-2222-4222-8222-222222222222",
      installmentId: null,
      status: "ACTIVE",
      createdAt: "2026-12-01T09:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      revokedAt: null,
      lastUsedAt: null,
    };
    const row = publicPaymentLinkListRow(listed, Date.parse("2026-12-02T00:00:00Z"));
    expect(row).toMatchObject({
      id: listed.id,
      statusLabel: "active",
      targetLabel: "Whole invoice",
      revocable: true,
    });
    expect(row).not.toHaveProperty("url");
    expect(row).not.toHaveProperty("token");
    expect(JSON.stringify(row)).not.toContain("/pay/");
  });

  it("marks expired and revoked links as not revocable", () => {
    const base: PublicPaymentLinkDto = {
      id: "22222222-2222-4222-8222-222222222222",
      installmentId: "33333333-3333-4333-8333-333333333333",
      status: "ACTIVE",
      createdAt: "2026-12-01T09:00:00.000Z",
      expiresAt: "2026-12-01T10:00:00.000Z",
      revokedAt: null,
      lastUsedAt: null,
    };
    const expired = publicPaymentLinkListRow(base, Date.parse("2026-12-02T00:00:00Z"));
    expect(expired.statusLabel).toBe("expired");
    expect(expired.targetLabel).toBe("One instalment");
    expect(expired.revocable).toBe(false);
    const revoked = publicPaymentLinkListRow(
      { ...base, status: "REVOKED", expiresAt: "2099-01-01T00:00:00.000Z" },
    );
    expect(revoked.statusLabel).toBe("revoked");
    expect(revoked.revocable).toBe(false);
  });
});
