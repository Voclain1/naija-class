import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { resolveResultPinKey } from "../result-checker/result-pin-key";

// Proof that the caller saw the impact preview of a staff operation
// (docs/modules/staff-management-v2.md §3.4).
//
// It is a seal over a digest, nothing more. It carries no data a client could
// act on and it grants nothing: the confirmation re-runs every authority and
// dependency check inside its own transaction and merely ALSO requires that the
// digest of what it sees equals the digest the preview saw. So a stolen,
// replayed, forged or stale token can at worst be refused.
//
// Keyed under the server secret every production API already refuses to start
// without (result-pin-key.ts), with a label of its own so the same key never
// produces a value usable elsewhere. Rotating that key only invalidates
// previews in flight (they live 10 minutes).

export const STAFF_PREVIEW_TTL_MS = 10 * 60 * 1000;
const LABEL = "staff-preview-v1:";

export type PreviewVerdict = "OK" | "INVALID" | "EXPIRED" | "MISMATCH";

/** Stable digest of whatever the preview's meaning depends on. */
export function digestOf(parts: unknown): string {
  return createHash("sha256").update(canonical(parts)).digest("hex");
}

export function signPreview(digest: string, now = Date.now()): { token: string; expiresAt: Date } {
  const exp = now + STAFF_PREVIEW_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ d: digest, e: exp })).toString("base64url");
  return { token: `${payload}.${mac(payload)}`, expiresAt: new Date(exp) };
}

export function verifyPreview(token: string, expectedDigest: string, now = Date.now()): PreviewVerdict {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return "INVALID";
  const payload = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(mac(payload));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return "INVALID";
  let parsed: { d?: unknown; e?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return "INVALID";
  }
  if (typeof parsed.d !== "string" || typeof parsed.e !== "number") return "INVALID";
  if (parsed.e <= now) return "EXPIRED";
  return parsed.d === expectedDigest ? "OK" : "MISMATCH";
}

function mac(payload: string): string {
  return createHmac("sha256", resolveResultPinKey()).update(LABEL + payload).digest("base64url");
}

/** JSON with sorted keys, so equal inputs always digest equally. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
