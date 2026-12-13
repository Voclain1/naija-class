import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { GET, POST } from "./route";

vi.mock("@/lib/client-ip-signature", () => ({ clientIpHeaders: () => ({}) }));
const id = "10000000-0000-4000-8000-000000000001";
const token = `${id}.${"a".repeat(43)}`;
const url = `http://localhost:3002/api/public-pay/${token}`;
const context = (action: string[]) => ({ params: Promise.resolve({ token, action }) });
afterEach(() => vi.unstubAllGlobals());

it("forwards public claim multipart and idempotency without forwarding cookies or authorization", async () => {
  const form = new FormData();
  form.set("paidToPreviousAccount", "true");
  const action = ["bank-transfer", "checkouts", id, "claims"];
  const fetcher = vi.fn(async (target: string, init: RequestInit) => {
    expect(target).toMatch(/\/public\/pay\/[^/]+\/bank-transfer\/checkouts\/[^/]+\/claims$/);
    const headers = new Headers(init.headers);
    expect(headers.get("idempotency-key")).toBe("retry-1");
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
    expect((await new Response(init.body, { headers }).formData()).get("paidToPreviousAccount")).toBe("true");
    return Response.json({ status: "PENDING" }, { status: 201 });
  });
  vi.stubGlobal("fetch", fetcher);
  const request = new NextRequest(url, { method: "POST", body: form, headers: {
    "Idempotency-Key": "retry-1", Cookie: "sk_portal_session=fictional", Authorization: "Bearer fictional",
  } });
  const response = await POST(request, context(action));
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(fetcher).toHaveBeenCalledOnce();
});

it("streams only PDF receipts and keeps error responses private", async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response("%PDF-fixture", { headers: { "Content-Type": "application/pdf" } }))
    .mockResolvedValueOnce(Response.json({ error: { code: "PAYMENT_LINK_EXPIRED" } }, { status: 410 }));
  vi.stubGlobal("fetch", fetcher);
  const action = ["claims", id, "receipt.pdf"];
  const response = await GET(new NextRequest(url), context(action));
  expect(await response.text()).toBe("%PDF-fixture");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const expired = await GET(new NextRequest(url), context([]));
  expect(expired.status).toBe(410);
  expect(expired.headers.get("referrer-policy")).toBe("no-referrer");
  expect(await expired.json()).toMatchObject({ error: { code: "PAYMENT_LINK_EXPIRED" } });
});

it("forwards Checkout 2.0 online initiation and verification without cookies or authorization", async () => {
  const fetcher = vi.fn(async (target: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("content-type")).toContain("application/json");
    return Response.json({ attemptId: id, status: "PENDING", authorizationUrl: null, amountKobo: 100, allocatedKobo: null, receiptAvailable: false });
  });
  vi.stubGlobal("fetch", fetcher);
  const headers = { "Content-Type": "application/json", Cookie: "sk_portal_session=fictional", Authorization: "Bearer fictional" };
  const start = await POST(
    new NextRequest(url, { method: "POST", headers, body: JSON.stringify({ requestId: id, returnOrigin: "https://portal.schoolkit.ng" }) }),
    context(["online"]),
  );
  expect(start.status).toBe(200);
  expect(fetcher.mock.calls[0]?.[0]).toMatch(/\/public\/pay\/[^/]+\/online$/);
  const verify = await POST(
    new NextRequest(url, { method: "POST", headers, body: "{}" }),
    context(["online", id, "verify"]),
  );
  expect(verify.status).toBe(200);
  expect(fetcher.mock.calls[1]?.[0]).toMatch(/\/online\/[^/]+\/verify$/);
});

it("streams the online attempt receipt PDF and rejects other online actions", async () => {
  const fetcher = vi.fn(async (target: string) => {
    expect(target).toMatch(/\/online\/[^/]+\/receipt\.pdf$/);
    return new Response("%PDF-fixture", { headers: { "Content-Type": "application/pdf" } });
  });
  vi.stubGlobal("fetch", fetcher);
  const receipt = await GET(new NextRequest(url), context(["online", id, "receipt.pdf"]));
  expect(receipt.status).toBe(200);
  expect(await receipt.text()).toBe("%PDF-fixture");
  for (const [method, action] of [
    ["GET", ["online"]],
    ["GET", ["online", id, "verify"]],
    ["POST", ["online", id, "receipt.pdf"]],
    ["POST", ["online", "not-a-uuid", "verify"]],
    ["POST", ["online", id, "refund"]],
  ] as const) {
    const response = method === "GET"
      ? await GET(new NextRequest(url), context([...action]))
      : await POST(new NextRequest(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }), context([...action]));
    expect(response.status).toBe(404);
  }
  expect(fetcher).toHaveBeenCalledOnce();
});

it("rejects unknown actions without making an upstream request", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const response = await GET(new NextRequest(url), context(["..", "finance"]));
  expect(response.status).toBe(404);
  expect(fetcher).not.toHaveBeenCalled();
});
