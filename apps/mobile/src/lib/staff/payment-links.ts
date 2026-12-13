import type { PublicPaymentLinkCreatedDto, PublicPaymentLinkDto } from "@school-kit/types";

// Checkout 2.0 staff payment links on the phone (docs/checkout-v2-api.md).
//
// Same semantics as the website: the only newly shared link is a canonical
// SchoolKit /pay/... URL returned once at creation. The list is metadata
// only — no URL can be reconstructed from it — and a lost URL is replaced
// by explicitly creating a new link. Legacy provider requests are managed
// (status/archive) but never shared from here.

/**
 * True only for an https SchoolKit checkout URL (never a provider URL).
 * Loopback http is the one exception: local dev and CI create links on
 * http://localhost:3002 (PORTAL_BASE_URL).
 */
export function isSchoolKitPayUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(loopback && parsed.protocol === "http:")) return false;
  if (host === "paystack.com" || host.endsWith(".paystack.com")) return false;
  // …/pay/<token>; a school-domain parent path may prefix it.
  return /(?:^|\/)pay\/[^/]+\/?$/.test(parsed.pathname);
}

/** The shareable URL from a freshly created link, or null if it is not SchoolKit's. */
export function createdSchoolKitPayUrl(
  created: PublicPaymentLinkCreatedDto | null | undefined,
): string | null {
  if (!created) return null;
  if (!Number.isFinite(Date.parse(created.expiresAt)) || Date.parse(created.expiresAt) <= Date.now()) {
    return null;
  }
  return isSchoolKitPayUrl(created.url) ? created.url : null;
}

/** WhatsApp/share-sheet text for a link shown at creation time. */
export function publicPaymentLinkShareMessage(input: {
  schoolName: string;
  studentName: string;
  created: PublicPaymentLinkCreatedDto;
}): string | null {
  const url = createdSchoolKitPayUrl(input.created);
  if (!url) return null;
  const expires = new Date(input.created.expiresAt).toLocaleDateString("en-NG", {
    dateStyle: "medium",
    timeZone: "Africa/Lagos",
  });
  return `${input.schoolName}: please use this SchoolKit link to pay ${input.studentName}'s school fees (expires ${expires}): ${url}`;
}

export type PublicPaymentLinkListRow = {
  id: string;
  statusLabel: string;
  targetLabel: string;
  expiresAt: string;
  revocable: boolean;
  // Deliberately no url/token: listing must never reconstruct a share URL.
};

/** Metadata-only view of a listed link, keyed by explicit id for revoke. */
export function publicPaymentLinkListRow(
  link: PublicPaymentLinkDto,
  nowMs: number = Date.now(),
): PublicPaymentLinkListRow {
  const status =
    link.status === "ACTIVE" && Date.parse(link.expiresAt) <= nowMs ? "EXPIRED" : link.status;
  return {
    id: link.id,
    statusLabel: status.toLowerCase(),
    targetLabel: link.installmentId ? "One instalment" : "Whole invoice",
    expiresAt: link.expiresAt,
    revocable: status === "ACTIVE",
  };
}
