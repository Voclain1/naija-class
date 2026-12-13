import type {
  PaymentLinkStateDto,
  PublicPaymentLinkCreatedDto,
  PublicPaymentLinkDto,
} from "@school-kit/types";

// Checkout 2.0 staff payment links (docs/checkout-v2-api.md).
//
// The ONLY link a staff surface may newly share is a canonical SchoolKit
// public link: POST /finance/invoices/:invoiceId/public-links returns the
// token-bearing /pay/... URL exactly once. The list endpoint returns
// metadata only (id, target, status, expiry) — the token is stored hashed,
// so a URL can never be recovered or reconstructed from a listed link.
// A lost URL is replaced by explicitly creating a NEW link, never by
// re-reading an old one.
//
// Legacy provider payment requests (GET/POST .../payment-link and
// .../payment-link/archive) manage previously issued Paystack requests
// only. Their URLs are never the default share: staff surfaces show their
// status and offer archival, and direct sharing to a fresh SchoolKit link.

/** How long a share action waits for link creation before sending without it. */
export const PAYMENT_LINK_CREATE_TIMEOUT_MS = 4000;

/**
 * True only for an https SchoolKit checkout URL (a /pay/<token> path on a
 * non-Paystack host). This is the guard that stops a legacy provider URL —
 * or any other URL a stale response might carry — from being quoted to a
 * family as the way to pay. The one exception is loopback http: local dev
 * and CI create links on http://localhost:3002 (PORTAL_BASE_URL), and
 * rejecting those would make every locally created link unshareable.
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
  // …/pay/<token> — the token segment must be present and non-empty. A
  // school-domain parent path may prefix it, so only the tail is pinned.
  return /(?:^|\/)pay\/[^/]+\/?$/.test(parsed.pathname);
}

/**
 * The URL from a freshly created canonical link, if it may be shared.
 * Anything that is not a SchoolKit /pay/... URL (for example a provider
 * URL from a legacy-shaped response) resolves to null: share nothing
 * rather than share the wrong destination.
 */
export function createdSchoolKitPayUrl(
  created: PublicPaymentLinkCreatedDto | null | undefined,
): string | null {
  if (!created) return null;
  if (!Number.isFinite(Date.parse(created.expiresAt)) || Date.parse(created.expiresAt) <= Date.now()) {
    return null;
  }
  return isSchoolKitPayUrl(created.url) ? created.url : null;
}

/**
 * Create a canonical link for a share action and resolve it to a quotable
 * SchoolKit URL. NEVER rejects: a 403 (a role without payment.record), a
 * network error, a slow response, or a non-SchoolKit URL all resolve to
 * null and the reminder goes out without that line. Each call mints a new
 * link — that is deliberate, because a previously created link's URL
 * cannot be shown again.
 */
export async function resolveCreatedSchoolKitPaymentLink(
  createLink: () => Promise<PublicPaymentLinkCreatedDto>,
  timeoutMs: number = PAYMENT_LINK_CREATE_TIMEOUT_MS,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const created = await Promise.race([createLink(), timeout]);
    return createdSchoolKitPayUrl(created);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Share text for a link shown at creation time — the only moment its URL exists client-side. */
export function publicPaymentLinkShareText(created: PublicPaymentLinkCreatedDto): string | null {
  const url = createdSchoolKitPayUrl(created);
  if (!url) return null;
  const expires = new Date(created.expiresAt).toLocaleString("en-NG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Lagos",
  });
  return `SchoolKit school payment link (expires ${expires} WAT): ${url}`;
}

export type PublicPaymentLinkListRow = {
  id: string;
  targetLabel: string;
  statusLabel: string;
  expiresAt: string;
  createdAt: string;
  lastUsedAt: string | null;
  revocable: boolean;
  // Deliberately no url/token field: listing is metadata only and must
  // never reconstruct a shareable URL.
};

/** Metadata-only view of a listed link. Never carries or rebuilds a URL. */
export function publicPaymentLinkListRow(
  link: PublicPaymentLinkDto,
  targetLabel: (installmentId: string | null) => string,
  nowMs: number = Date.now(),
): PublicPaymentLinkListRow {
  const status =
    link.status === "ACTIVE" && Date.parse(link.expiresAt) <= nowMs ? "EXPIRED" : link.status;
  return {
    id: link.id,
    targetLabel: targetLabel(link.installmentId),
    statusLabel: status.toLowerCase(),
    expiresAt: link.expiresAt,
    createdAt: link.createdAt,
    lastUsedAt: link.lastUsedAt,
    revocable: status === "ACTIVE",
  };
}

/**
 * Plain-language status for a LEGACY provider payment request. Management
 * copy only: it never includes the provider URL, because new sharing goes
 * through a canonical SchoolKit link.
 */
export function legacyPaymentRequestStatusLabel(
  state: PaymentLinkStateDto | null | undefined,
): string {
  if (!state) return "Checking for a legacy payment request…";
  switch (state.state) {
    case "LIVE":
      return "A legacy provider payment request is still live for this target. Create a SchoolKit payment link above for any new sharing; archive the legacy request here when it should stop accepting payments.";
    case "CREATING":
      return state.lifecycle === "INVALIDATION_PENDING"
        ? "A legacy provider payment request is being invalidated. Refresh before relying on its status."
        : "A legacy provider payment request is being prepared or archived. Refresh shortly.";
    case "RETRYABLE_FAILURE":
      return state.lifecycle === "EXPIRED"
        ? "The legacy provider payment request has expired. Use a SchoolKit payment link for new sharing."
        : "The last legacy provider payment request could not be completed. Use a SchoolKit payment link for new sharing.";
    case "CONNECT_PAYSTACK":
      return "No legacy provider payment request exists, and online payment is not connected. SchoolKit payment links can still be created above.";
    case "NOT_CREATED":
      return state.lifecycle === "ALREADY_PAID"
        ? "This invoice is already paid, so no legacy payment request is needed."
        : "No legacy provider payment request exists for this target.";
  }
}
