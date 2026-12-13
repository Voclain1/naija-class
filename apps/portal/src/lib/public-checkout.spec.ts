import { describe, expect, it, vi } from "vitest";
import type { PublicOnlinePaymentDto, PublicPaymentPageDto } from "@school-kit/types";
import {
  InFlightGuard, PublicCheckoutError, availableMethods, clearCheckoutSession,
  createPublicCheckoutClient, onlineOutcome, onlineReceiptPath, parsePartialAmountKobo,
  paystackAuthorizationUrl, publicCheckoutErrorMessage, readInitiation, readReturnState,
  redirectTarget, requestIdForAction, saveReturnState, verifyDelayMs, type StorageLike,
} from "./public-checkout";

// Fictional data only. Fetch and storage are mocked; no provider is contacted.

const token = "fictional-token";
const attemptId = "10000000-0000-4000-8000-0000000000aa";
const requestId = "10000000-0000-4000-8000-0000000000bb";

function memoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

function page(paystack: boolean, bankTransfer: boolean): Pick<PublicPaymentPageDto, "methods"> {
  return {
    methods: {
      paystack: { available: paystack, url: null, startsOnDemand: true },
      bankTransfer: { available: bankTransfer, unavailableReason: bankTransfer ? null : "SCHOOL_NOT_OPTED_IN" },
    },
  };
}

function dto(overrides: Partial<PublicOnlinePaymentDto> = {}): PublicOnlinePaymentDto {
  return {
    attemptId,
    status: "PENDING",
    authorizationUrl: null,
    amountKobo: 5_000_000,
    allocatedKobo: null,
    receiptAvailable: false,
    ...overrides,
  };
}

describe("method matrix — only backend-available methods", () => {
  it.each<[boolean, boolean, { paystack: boolean; bankTransfer: boolean; neither: boolean }]>([
    [true, false, { paystack: true, bankTransfer: false, neither: false }],
    [false, true, { paystack: false, bankTransfer: true, neither: false }],
    [true, true, { paystack: true, bankTransfer: true, neither: false }],
    [false, false, { paystack: false, bankTransfer: false, neither: true }],
  ])("paystack=%s bankTransfer=%s", (paystack, bankTransfer, expected) => {
    expect(availableMethods(page(paystack, bankTransfer))).toEqual(expected);
  });

  it("ignores a legacy paystack url: availability alone never yields a redirect", () => {
    const legacy = page(true, false);
    legacy.methods.paystack.url = "https://checkout.paystack.com/fictional";
    expect(availableMethods(legacy).paystack).toBe(true);
    // No initiation response, no redirect target — loading cannot redirect.
    expect(redirectTarget(dto())).toBeUndefined();
  });
});

describe("explicit initiation", () => {
  it("posts requestId, target, partial amount and returnOrigin to the scoped endpoint", async () => {
    const fetcher = vi.fn(async () => Response.json(dto({ authorizationUrl: "https://checkout.paystack.com/fictional" })));
    const client = createPublicCheckoutClient(fetcher);
    const result = await client.startOnline(token, {
      requestId,
      installmentId: "10000000-0000-4000-8000-0000000000cc",
      amountKobo: 2_500_000,
      returnOrigin: "https://portal.schoolkit.ng",
    });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/public-pay/${token}/online`);
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(JSON.parse(init.body as string)).toEqual({
      requestId,
      installmentId: "10000000-0000-4000-8000-0000000000cc",
      amountKobo: 2_500_000,
      returnOrigin: "https://portal.schoolkit.ng",
    });
    expect(redirectTarget(result)).toBe("https://checkout.paystack.com/fictional");
  });

  it("omits amount and installment for a full, whole-invoice payment", async () => {
    const fetcher = vi.fn(async () => Response.json(dto()));
    await createPublicCheckoutClient(fetcher).startOnline(token, {
      requestId,
      returnOrigin: "https://virgo.schoolkit.ng",
    });
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ requestId, returnOrigin: "https://virgo.schoolkit.ng" });
  });

  it("verify sends no callback parameters as evidence", async () => {
    const fetcher = vi.fn(async () => Response.json(dto({ status: "SUCCESS", allocatedKobo: 5_000_000 })));
    await createPublicCheckoutClient(fetcher).verifyOnline(token, attemptId);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/public-pay/${token}/online/${attemptId}/verify`);
    expect(JSON.parse(init.body as string)).toEqual({});
  });

  it("only redirects to an HTTPS Paystack URL from a pending initiation", () => {
    expect(paystackAuthorizationUrl("https://checkout.paystack.com/x")).toBe("https://checkout.paystack.com/x");
    expect(paystackAuthorizationUrl("https://paystack.com/x")).toBe("https://paystack.com/x");
    for (const bad of [
      "http://checkout.paystack.com/x",
      "https://checkout.paystack.com.evil.example/x",
      "https://evil.example/x",
      "https://user:pass@checkout.paystack.com/x",
      "not a url",
      null,
      undefined,
    ]) {
      expect(paystackAuthorizationUrl(bad)).toBeUndefined();
    }
    // A terminal replay never redirects, even if it carries a URL.
    expect(redirectTarget(dto({ status: "SUCCESS", authorizationUrl: "https://checkout.paystack.com/x" }))).toBeUndefined();
    expect(redirectTarget(dto({ status: "FAILED", authorizationUrl: "https://checkout.paystack.com/x" }))).toBeUndefined();
  });

  it("duplicate clicks run the initiation once", async () => {
    const guard = new InFlightGuard();
    let release!: () => void;
    const work = vi.fn(() => new Promise<string>((resolve) => (release = () => resolve("done"))));
    const first = guard.run(work);
    const second = guard.run(work);
    expect(work).toHaveBeenCalledOnce();
    release();
    await expect(first).resolves.toBe("done");
    await expect(second).resolves.toBeUndefined();
    // After completion a genuinely new explicit action may run again.
    await expect(guard.run(async () => "again")).resolves.toBe("again");
  });
});

describe("stable requestId and same-tab session state", () => {
  it("reuses the requestId for the same action across retries/reloads", () => {
    const storage = memoryStorage();
    const action = { token, installmentId: null, amountKobo: null };
    const first = requestIdForAction(storage, action, () => requestId);
    const retry = requestIdForAction(storage, action, () => "10000000-0000-4000-8000-0000000000dd");
    expect(first).toBe(requestId);
    expect(retry).toBe(requestId);
    expect(readInitiation(storage)).toEqual({ ...action, requestId });
  });

  it("a changed amount or target is a new action with a new requestId", () => {
    const storage = memoryStorage();
    requestIdForAction(storage, { token, installmentId: null, amountKobo: null }, () => requestId);
    const changed = requestIdForAction(
      storage,
      { token, installmentId: null, amountKobo: 100_000 },
      () => "10000000-0000-4000-8000-0000000000dd",
    );
    expect(changed).toBe("10000000-0000-4000-8000-0000000000dd");
  });

  it("return pairing round-trips in session storage and clears after finishing", () => {
    const storage = memoryStorage();
    saveReturnState(storage, { token, attemptId });
    expect(readReturnState(storage)).toEqual({ token, attemptId });
    clearCheckoutSession(storage);
    expect(readReturnState(storage)).toBeNull();
    expect(storage.map.size).toBe(0);
  });

  it("malformed or missing pairing is treated as no return state", () => {
    const storage = memoryStorage();
    expect(readReturnState(storage)).toBeNull();
    storage.setItem("schoolkit.public-checkout.return.v1", "{not json");
    expect(readReturnState(storage)).toBeNull();
    storage.setItem("schoolkit.public-checkout.return.v1", JSON.stringify({ token: 42 }));
    expect(readReturnState(storage)).toBeNull();
    expect(readReturnState(null)).toBeNull();
  });
});

describe("return verification outcomes", () => {
  it("pending keeps verifying with bounded backoff", () => {
    expect(onlineOutcome(dto())).toMatchObject({ kind: "pending", terminal: false, shouldKeepVerifying: true, canDownloadReceipt: false });
    expect([0, 1, 2, 3, 4, 5, 6].map(verifyDelayMs)).toEqual([0, 2_000, 4_000, 8_000, 15_000, 30_000, null]);
  });

  it("success with allocation allows the receipt only when it is ready", () => {
    const ready = dto({ status: "SUCCESS", allocatedKobo: 5_000_000, receiptAvailable: true });
    expect(onlineOutcome(ready)).toMatchObject({ kind: "success-allocated", terminal: true, canDownloadReceipt: true, shouldKeepVerifying: false });
    const generating = dto({ status: "SUCCESS", allocatedKobo: 5_000_000, receiptAvailable: false });
    expect(onlineOutcome(generating)).toMatchObject({ canDownloadReceipt: false, shouldKeepVerifying: true });
    expect(onlineReceiptPath(token, attemptId)).toBe(`/api/public-pay/${token}/online/${attemptId}/receipt.pdf`);
  });

  it("zero allocation is reconciliation: no ordinary receipt even if flagged available", () => {
    const zero = dto({ status: "SUCCESS", allocatedKobo: 0, receiptAvailable: true });
    expect(onlineOutcome(zero)).toMatchObject({
      kind: "success-zero-allocation",
      terminal: true,
      canDownloadReceipt: false,
      surplusKobo: 5_000_000,
      shouldKeepVerifying: false,
    });
  });

  it("surplus over the allocation is explained, receipt covers the allocated part", () => {
    const surplus = dto({ status: "SUCCESS", amountKobo: 6_000_000, allocatedKobo: 5_000_000, receiptAvailable: true });
    expect(onlineOutcome(surplus)).toMatchObject({ kind: "success-surplus", surplusKobo: 1_000_000, canDownloadReceipt: true });
  });

  it("success without an allocation figure stays unconfirmed, never a receipt", () => {
    expect(onlineOutcome(dto({ status: "SUCCESS", allocatedKobo: null }))).toMatchObject({
      kind: "success-allocation-unconfirmed",
      terminal: false,
      canDownloadReceipt: false,
      shouldKeepVerifying: true,
    });
  });

  it.each(["FAILED", "REVERSED"] as const)("%s is terminal with no receipt", (status) => {
    expect(onlineOutcome(dto({ status, allocatedKobo: 0, receiptAvailable: true }))).toMatchObject({
      kind: status.toLowerCase(),
      terminal: true,
      canDownloadReceipt: false,
      shouldKeepVerifying: false,
    });
  });
});

describe("partial amount entry", () => {
  it("parses naira to exact kobo and treats the full amount as omitted", () => {
    expect(parsePartialAmountKobo("25000", 5_000_000)).toEqual({ ok: true, amountKobo: 2_500_000 });
    expect(parsePartialAmountKobo("₦25,000.50", 5_000_000)).toEqual({ ok: true, amountKobo: 2_500_050 });
    expect(parsePartialAmountKobo("50000", 5_000_000)).toEqual({ ok: true, amountKobo: undefined });
  });

  it.each(["", "0", "-5", "12.345", "abc", "1e4"])("rejects %j", (input) => {
    expect(parsePartialAmountKobo(input, 5_000_000).ok).toBe(false);
  });

  it("rejects more than the outstanding amount", () => {
    const result = parsePartialAmountKobo("50000.01", 5_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/more than the amount outstanding/);
  });
});

describe("error states", () => {
  it("expired/revoked (410) tells the payer not to pay again", () => {
    const message = publicCheckoutErrorMessage(410, "PAYMENT_LINK_EXPIRED");
    expect(message).toMatch(/expired or been revoked/);
    expect(message).toMatch(/do not pay again/);
    expect(new PublicCheckoutError(410).kind).toBe("expired");
  });

  it("unknown attempt (404), invalid (400) and conflict (409) classify distinctly", () => {
    expect(new PublicCheckoutError(404).kind).toBe("not-found");
    expect(new PublicCheckoutError(400).kind).toBe("invalid");
    expect(new PublicCheckoutError(409).kind).toBe("conflict");
    expect(publicCheckoutErrorMessage(409)).toMatch(/do not pay twice/);
    expect(publicCheckoutErrorMessage(404)).toMatch(/reopen the original link/i);
  });

  it("client surfaces status and code from the API error envelope", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ error: { code: "PAYMENT_LINK_EXPIRED", message: "gone" } }, { status: 410 }),
    );
    await expect(createPublicCheckoutClient(fetcher).verifyOnline(token, attemptId)).rejects.toMatchObject({
      status: 410,
      code: "PAYMENT_LINK_EXPIRED",
      kind: "expired",
    });
  });

  it("network failure is retry-safe wording, with no token in the message", async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const failure = await createPublicCheckoutClient(fetcher)
      .startOnline(token, { requestId, returnOrigin: "https://portal.schoolkit.ng" })
      .catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(PublicCheckoutError);
    expect((failure as Error).message).toMatch(/will not create a second payment/);
    expect((failure as Error).message).not.toContain(token);
  });
});
