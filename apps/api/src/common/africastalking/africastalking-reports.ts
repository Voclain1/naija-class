import { createHash, timingSafeEqual } from "node:crypto";

// Africa's Talking delivery reports are unsigned form posts (id, status,
// phoneNumber, networkCode, failureReason, retryCount). Because there is no
// provider signature to verify, the callback URL itself must carry a secret
// token, and this verifier is the gate. Reports are never trusted for
// billing settlement on their own: a later inbox/reconciliation slice must
// persist them idempotently before any wallet state changes.

export type AfricaTalkingDeliveryState = "SENT" | "DELIVERED" | "FAILED";

export interface AfricaTalkingDeliveryReport {
  providerRef: string;
  state: AfricaTalkingDeliveryState;
  failureReason: string | null;
  retryCount: number | null;
}

const STATES = new Map<string, AfricaTalkingDeliveryState>([
  ["submitted", "SENT"],
  ["sent", "SENT"],
  ["buffered", "SENT"],
  ["success", "DELIVERED"],
  ["delivered", "DELIVERED"],
  ["failed", "FAILED"],
  ["rejected", "FAILED"],
  ["expired", "FAILED"],
]);

function textField(payload: Record<string, unknown>, key: string, max: number): string | null {
  const value = payload[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

export function parseAfricaTalkingDeliveryReport(
  payload: unknown,
): AfricaTalkingDeliveryReport | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const providerRef = textField(record, "id", 160);
  const status = textField(record, "status", 60);
  if (!providerRef || !/^[A-Za-z0-9_-]+$/.test(providerRef) || !status) return null;
  const state = STATES.get(status.toLowerCase());
  if (!state) return null;
  const failureReason = textField(record, "failureReason", 200);
  const retryRaw = record.retryCount;
  const retryCount =
    typeof retryRaw === "number" && Number.isSafeInteger(retryRaw) && retryRaw >= 0
      ? retryRaw
      : typeof retryRaw === "string" && /^\d{1,6}$/.test(retryRaw)
        ? Number(retryRaw)
        : null;
  // phoneNumber/networkCode are deliberately dropped: delivery state is
  // correlated by providerRef, and retaining the number adds PII without
  // adding evidence.
  return { providerRef, state, failureReason, retryCount };
}

export function africaTalkingReportTokenMatches(
  configuredToken: string | undefined,
  presentedToken: unknown,
): boolean {
  if (!configuredToken || configuredToken.length < 32 || configuredToken === "replace-me") {
    return false;
  }
  if (typeof presentedToken !== "string" || !presentedToken) return false;
  const expected = createHash("sha256").update(configuredToken).digest();
  const presented = createHash("sha256").update(presentedToken).digest();
  return timingSafeEqual(expected, presented);
}
