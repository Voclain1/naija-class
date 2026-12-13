// Checkout 2.0 public (capability-link) online payment — pure helpers.
//
// Contract: docs/checkout-v2-api.md. The rules this module encodes:
//  - Online payment starts ONLY on an explicit payer action. Nothing here
//    initiates or redirects as a side effect of loading a page; the legacy
//    `methods.paystack.url` field is never used (it is null in Checkout 2.0).
//  - One requestId per payer action, persisted in same-tab sessionStorage so
//    a timeout/reload retry replays the same action instead of creating a
//    second attempt.
//  - The token + attemptId pairing lives in sessionStorage only (never
//    localStorage, analytics or logs) and is cleared when the payer finishes.
//  - Paystack callback query parameters are never proof of payment; status
//    comes exclusively from the scoped verify endpoint.
//  - Money is integer kobo from the API. The frontend displays API figures;
//    the only arithmetic here is parsing the payer's typed naira amount into
//    kobo and, for explanation, the difference between two API figures
//    (amount received vs amount allocated). No balance is ever computed.

import type { PublicOnlinePaymentDto, PublicPaymentPageDto } from "@school-kit/types";

export type { PublicOnlinePaymentDto };

export const PUBLIC_PAY_BASE = "/api/public-pay";

export function publicPayEndpoint(token: string): string {
  return `${PUBLIC_PAY_BASE}/${encodeURIComponent(token)}`;
}

export function onlineReceiptPath(token: string, attemptId: string): string {
  return `${publicPayEndpoint(token)}/online/${encodeURIComponent(attemptId)}/receipt.pdf`;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type PublicCheckoutErrorKind =
  | "expired" // 410 — capability expired or revoked
  | "not-found" // 404 — unknown link or attempt
  | "invalid" // 400 — invalid payload
  | "conflict" // 409 — stale balance, disabled method, pending attempt, bad origin
  | "rate-limited" // 429
  | "other";

export class PublicCheckoutError extends Error {
  readonly kind: PublicCheckoutErrorKind;
  constructor(
    readonly status: number,
    readonly code?: string,
    serverMessage?: string,
  ) {
    super(publicCheckoutErrorMessage(status, code, serverMessage));
    this.name = "PublicCheckoutError";
    this.kind = classifyPublicCheckoutError(status, code);
  }
}

export function classifyPublicCheckoutError(status: number, code?: string): PublicCheckoutErrorKind {
  if (status === 410 || code === "PAYMENT_LINK_EXPIRED") return "expired";
  if (status === 404) return "not-found";
  if (status === 400) return "invalid";
  if (status === 409) return "conflict";
  if (status === 429) return "rate-limited";
  return "other";
}

export function publicCheckoutErrorMessage(status: number, code?: string, serverMessage?: string): string {
  switch (classifyPublicCheckoutError(status, code)) {
    case "expired":
      return "This payment link has expired or been revoked. Ask the school for a new link. If you already paid, do not pay again — the school can still reconcile that payment.";
    case "not-found":
      return "This payment link or payment attempt could not be found. Reopen the original link from the school, or contact the school for help.";
    case "invalid":
      return serverMessage || "That payment request was not valid. Check the amount and try again.";
    case "conflict":
      return (
        serverMessage ||
        "This payment could not be started. The balance or available methods may have changed, or another payment may already be in progress. Refresh this page and check the status before paying again — do not pay twice."
      );
    case "rate-limited":
      return "Too many requests. Wait a little before trying again, or contact the school.";
    default:
      return serverMessage || "Could not complete the request. Try again.";
  }
}

// ---------------------------------------------------------------------------
// Method matrix — only what the backend advertises
// ---------------------------------------------------------------------------

export interface AvailableMethods {
  paystack: boolean;
  bankTransfer: boolean;
  neither: boolean;
}

export function availableMethods(page: Pick<PublicPaymentPageDto, "methods">): AvailableMethods {
  // `available` is the backend's word on opt-in, routing and credentials.
  // The transitional `url` is deliberately ignored: online payment starts
  // on demand via POST /online after the payer selects the method.
  const paystack = page.methods.paystack.available === true;
  const bankTransfer = page.methods.bankTransfer.available === true;
  return { paystack, bankTransfer, neither: !paystack && !bankTransfer };
}

// ---------------------------------------------------------------------------
// Redirect safety — only the URL from an explicit initiation, same tab
// ---------------------------------------------------------------------------

export function paystackAuthorizationUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      (url.hostname === "paystack.com" || url.hostname === "checkout.paystack.com") &&
      !url.username &&
      !url.password
    ) {
      return url.href;
    }
  } catch {
    /* Unusable redirect URL: never navigate to it. */
  }
  return undefined;
}

/**
 * Where an explicit initiation may send the payer, if anywhere. A pending
 * attempt with no (valid) URL means initialisation is in flight or
 * uncertain: stay on the page and verify — never guess a destination.
 */
export function redirectTarget(dto: PublicOnlinePaymentDto): string | undefined {
  if (dto.status !== "PENDING") return undefined;
  return paystackAuthorizationUrl(dto.authorizationUrl);
}

// ---------------------------------------------------------------------------
// Amount entry (partial payments) — typed naira -> integer kobo, no floats
// ---------------------------------------------------------------------------

export type AmountSelection =
  | { ok: true; amountKobo: number | undefined } // undefined = pay the full payable amount (omit amountKobo)
  | { ok: false; error: string };

export function parsePartialAmountKobo(input: string, payableKobo: number): AmountSelection {
  const cleaned = input.trim().replace(/[₦,\s]/g, "");
  if (!cleaned) return { ok: false, error: "Enter the amount you want to pay." };
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) return { ok: false, error: "Enter an amount like 25000 or 25000.50." };
  const kobo = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0") || 0);
  if (!Number.isSafeInteger(kobo) || kobo <= 0) return { ok: false, error: "Enter an amount greater than ₦0." };
  if (kobo > payableKobo) {
    return { ok: false, error: "That is more than the amount outstanding. Pay the full outstanding amount instead." };
  }
  // Paying exactly the outstanding amount is a full payment: omit amountKobo
  // so the server uses its own current figure.
  if (kobo === payableKobo) return { ok: true, amountKobo: undefined };
  return { ok: true, amountKobo: kobo };
}

// ---------------------------------------------------------------------------
// Same-tab session state (sessionStorage only; injectable for tests)
// ---------------------------------------------------------------------------

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function sessionStorageOrNull(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null; // Storage blocked (private mode etc.): degrade, never crash checkout.
  }
}

const RETURN_STATE_KEY = "schoolkit.public-checkout.return.v1";
const INITIATION_KEY = "schoolkit.public-checkout.initiation.v1";

export interface ReturnState {
  token: string;
  attemptId: string;
}

function readJson(storage: StorageLike | null, key: string): unknown {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeJson(storage: StorageLike | null, key: string, value: unknown): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* Best effort: the return page then asks the payer to reopen the link. */
  }
}

function remove(storage: StorageLike | null, key: string): void {
  try {
    storage?.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function saveReturnState(storage: StorageLike | null, state: ReturnState): void {
  writeJson(storage, RETURN_STATE_KEY, { v: 1, token: state.token, attemptId: state.attemptId });
}

export function readReturnState(storage: StorageLike | null): ReturnState | null {
  const value = readJson(storage, RETURN_STATE_KEY) as Partial<ReturnState> | null;
  if (!value || typeof value.token !== "string" || !value.token || typeof value.attemptId !== "string" || !value.attemptId) {
    return null;
  }
  return { token: value.token, attemptId: value.attemptId };
}

export function clearReturnState(storage: StorageLike | null): void {
  remove(storage, RETURN_STATE_KEY);
}

export interface InitiationRecord {
  token: string;
  requestId: string;
  installmentId: string | null;
  amountKobo: number | null; // null = full outstanding amount
}

/**
 * The stable requestId for one payer action. Reused across timeout/reload
 * retries of the SAME action (same link, target and amount); a changed
 * action gets a fresh ID. The record is cleared once the attempt is known
 * (return state saved) or reaches a terminal state, so a later, genuinely
 * new payment never replays an old one.
 */
export function requestIdForAction(
  storage: StorageLike | null,
  action: Omit<InitiationRecord, "requestId">,
  newId: () => string = () => crypto.randomUUID(),
): string {
  const existing = readJson(storage, INITIATION_KEY) as Partial<InitiationRecord> | null;
  if (
    existing &&
    existing.token === action.token &&
    existing.installmentId === action.installmentId &&
    existing.amountKobo === action.amountKobo &&
    typeof existing.requestId === "string" &&
    existing.requestId
  ) {
    return existing.requestId;
  }
  const requestId = newId();
  writeJson(storage, INITIATION_KEY, { v: 1, ...action, requestId });
  return requestId;
}

export function readInitiation(storage: StorageLike | null): InitiationRecord | null {
  const value = readJson(storage, INITIATION_KEY) as Partial<InitiationRecord> | null;
  if (!value || typeof value.token !== "string" || typeof value.requestId !== "string") return null;
  return {
    token: value.token,
    requestId: value.requestId,
    installmentId: typeof value.installmentId === "string" ? value.installmentId : null,
    amountKobo: typeof value.amountKobo === "number" ? value.amountKobo : null,
  };
}

export function clearInitiation(storage: StorageLike | null): void {
  remove(storage, INITIATION_KEY);
}

/** Clear every trace of the pairing once the payer has finished. */
export function clearCheckoutSession(storage: StorageLike | null): void {
  clearReturnState(storage);
  clearInitiation(storage);
}

// ---------------------------------------------------------------------------
// Duplicate-click protection
// ---------------------------------------------------------------------------

export class InFlightGuard {
  private running = false;
  get busy(): boolean {
    return this.running;
  }
  /** Runs `fn` unless a previous run is still in flight (then returns undefined). */
  async run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (this.running) return undefined;
    this.running = true;
    try {
      return await fn();
    } finally {
      this.running = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Outcome interpretation (verify / initiation response)
// ---------------------------------------------------------------------------

export type OnlineOutcomeKind =
  | "pending" // not yet confirmed; keep verifying with backoff
  | "success-allocated" // funds received and allocated; receipt may download
  | "success-zero-allocation" // funds received, nothing allocated: reconciliation, no ordinary receipt
  | "success-surplus" // allocated, but less than received: surplus is reconciled by the school
  | "success-allocation-unconfirmed" // funds received, allocation figure not yet reported
  | "failed"
  | "reversed";

export interface OnlineOutcome {
  kind: OnlineOutcomeKind;
  terminal: boolean;
  /** Only a successful, positively allocated payment with a ready receipt. */
  canDownloadReceipt: boolean;
  /** amountKobo - allocatedKobo when positive (display explanation only). */
  surplusKobo: number;
  /** Whether another verify poll could change what we show. */
  shouldKeepVerifying: boolean;
}

export function onlineOutcome(dto: PublicOnlinePaymentDto): OnlineOutcome {
  const allocated = dto.allocatedKobo;
  const surplusKobo = allocated !== null && dto.amountKobo > allocated ? dto.amountKobo - allocated : 0;
  switch (dto.status) {
    case "PENDING":
      return { kind: "pending", terminal: false, canDownloadReceipt: false, surplusKobo: 0, shouldKeepVerifying: true };
    case "FAILED":
      return { kind: "failed", terminal: true, canDownloadReceipt: false, surplusKobo: 0, shouldKeepVerifying: false };
    case "REVERSED":
      return { kind: "reversed", terminal: true, canDownloadReceipt: false, surplusKobo: 0, shouldKeepVerifying: false };
    case "SUCCESS": {
      if (allocated === null) {
        return {
          kind: "success-allocation-unconfirmed",
          terminal: false,
          canDownloadReceipt: false,
          surplusKobo: 0,
          shouldKeepVerifying: true,
        };
      }
      if (allocated <= 0) {
        return {
          kind: "success-zero-allocation",
          terminal: true,
          canDownloadReceipt: false,
          surplusKobo,
          shouldKeepVerifying: false,
        };
      }
      return {
        kind: surplusKobo > 0 ? "success-surplus" : "success-allocated",
        terminal: true,
        canDownloadReceipt: dto.receiptAvailable === true,
        surplusKobo,
        // Receipt may still be generating; a bounded re-verify can surface it.
        shouldKeepVerifying: dto.receiptAvailable !== true,
      };
    }
  }
}

/** Bounded verify polling: delays before poll 1..n, then manual retry only. */
export const VERIFY_BACKOFF_MS = [0, 2_000, 4_000, 8_000, 15_000, 30_000] as const;

export function verifyDelayMs(pollIndex: number): number | null {
  return pollIndex >= 0 && pollIndex < VERIFY_BACKOFF_MS.length
    ? (VERIFY_BACKOFF_MS[pollIndex] ?? null)
    : null;
}

// ---------------------------------------------------------------------------
// API client (fetch injectable; no credentials, no referrer, no caching)
// ---------------------------------------------------------------------------

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface StartOnlineInput {
  requestId: string;
  installmentId?: string;
  amountKobo?: number;
  returnOrigin: string;
}

export interface PublicCheckoutClient {
  startOnline(token: string, input: StartOnlineInput, signal?: AbortSignal): Promise<PublicOnlinePaymentDto>;
  verifyOnline(token: string, attemptId: string, signal?: AbortSignal): Promise<PublicOnlinePaymentDto>;
}

export function createPublicCheckoutClient(fetchFn: FetchLike = (url, init) => fetch(url, init)): PublicCheckoutClient {
  async function post<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        redirect: "error",
        signal,
      });
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") throw cause;
      throw new PublicCheckoutError(0, undefined, "Could not reach SchoolKit. Check your connection and try again — retrying is safe and will not create a second payment.");
    }
    const parsed = (await response.json().catch(() => null)) as
      | (T & { error?: { code?: string; message?: string } })
      | null;
    if (!response.ok) {
      throw new PublicCheckoutError(response.status, parsed?.error?.code, parsed?.error?.message);
    }
    return parsed as T;
  }

  return {
    startOnline(token, input, signal) {
      // Omit optional fields entirely: omitted amount = full outstanding
      // balance, omitted installmentId = the link's locked target.
      const body: Record<string, unknown> = { requestId: input.requestId, returnOrigin: input.returnOrigin };
      if (input.installmentId) body.installmentId = input.installmentId;
      if (input.amountKobo !== undefined) body.amountKobo = input.amountKobo;
      return post<PublicOnlinePaymentDto>(`${publicPayEndpoint(token)}/online`, body, signal);
    },
    verifyOnline(token, attemptId, signal) {
      // No callback parameters are ever sent as evidence.
      return post<PublicOnlinePaymentDto>(
        `${publicPayEndpoint(token)}/online/${encodeURIComponent(attemptId)}/verify`,
        {},
        signal,
      );
    },
  };
}
