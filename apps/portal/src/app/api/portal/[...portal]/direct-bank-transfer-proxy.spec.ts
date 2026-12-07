import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BANK_TRANSFER_LIMITS } from "@school-kit/types";
import { GET, POST } from "./route";

vi.mock("@/lib/client-ip-signature", () => ({ clientIpHeaders: () => ({}) }));

vi.mock("next/headers", () => ({
  cookies: async () => new Map([["sk_portal_session", { value: "fictional-guardian-session" }]]),
  headers: async () => new Headers({ host: "localhost:3002" }),
}));

const checkoutId = "10000000-0000-4000-8000-000000000001";
const portal = ["bank-transfer", "checkouts", checkoutId, "claims"];
const url = `http://localhost:3002/api/portal/${portal.join("/")}`;

afterEach(() => vi.unstubAllGlobals());

describe("guardian bank transfer proxy", () => {
  it("preserves multipart proof, boundary, guardian auth and idempotency while disabling cache", async () => {
    const body = new FormData();
    body.set("amountKobo", "1250050");
    body.set("proof", new File(["%PDF-1.7 fixture"], "fixture.pdf", { type: "application/pdf" }));
    const request = new NextRequest(url, { method: "POST", body, headers: { "Idempotency-Key": "fictional-retry-key" } });
    const contentType = request.headers.get("content-type");
    const forward = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.get("content-type")).toBe(contentType);
      expect(headers.get("authorization")).toBe("Bearer fictional-guardian-session");
      expect(headers.get("idempotency-key")).toBe("fictional-retry-key");
      const forwarded = await new Response(init.body, { headers: { "content-type": contentType! } }).formData();
      expect(forwarded.get("amountKobo")).toBe("1250050");
      expect(await (forwarded.get("proof") as File).text()).toBe("%PDF-1.7 fixture");
      expect(init.cache).toBe("no-store");
      return new Response(JSON.stringify({ status: "PENDING" }), { status: 201 });
    });
    vi.stubGlobal("fetch", forward);
    const result = await POST(request, { params: Promise.resolve({ portal }) });
    expect(forward).toHaveBeenCalledOnce();
    expect(result.status).toBe(201);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  });

  it("blocks oversized multipart bodies before forwarding", async () => {
    const body = new FormData();
    body.set("proof", new File([new Uint8Array(BANK_TRANSFER_LIMITS.proofMaxBytes + 65_537)], "fixture.pdf"));
    const forward = vi.fn();
    vi.stubGlobal("fetch", forward);
    const result = await POST(new NextRequest(url, { method: "POST", body }), { params: Promise.resolve({ portal }) });
    expect(forward).not.toHaveBeenCalled();
    expect(result.status).toBe(413);
    expect(await result.json()).toMatchObject({ error: { code: "FILE_TOO_LARGE" } });
  });
});

it("streams a guardian receipt only through the authorized student payment route", async () => {
  const forward = vi.fn(async (_url: string, init: RequestInit) => {
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer fictional-guardian-session");
    return new Response("%PDF-fixture", { headers: { "Content-Type": "application/pdf" } });
  });
  vi.stubGlobal("fetch", forward);
  const path = ["students", checkoutId, "payments", checkoutId, "receipt.pdf"];
  const response = await GET(new NextRequest(url), { params: Promise.resolve({ portal: path }) });
  expect(await response.text()).toBe("%PDF-fixture");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
});

describe("guardian invoice downloads", () => {
  const studentId = "20000000-0000-4000-8000-000000000002";
  const call = (path: string[]) => GET(new NextRequest(`http://localhost:3002/api/portal/${path.join("/")}`), { params: Promise.resolve({ portal: path }) });

  it("streams an invoice PDF and an all-invoices zip as files, with the API's file name", async () => {
    vi.stubGlobal("fetch", vi.fn(async (u: string) => u.endsWith(".zip")
      ? new Response("PK-fixture", { headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="invoices.zip"' } })
      : new Response("%PDF-fixture", { headers: { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="invoice-1.pdf"' } })));

    const pdf = await call(["students", studentId, "invoices", checkoutId, "invoice.pdf"]);
    expect(await pdf.text()).toBe("%PDF-fixture");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toBe('attachment; filename="invoice-1.pdf"');
    expect(pdf.headers.get("cache-control")).toBe("no-store");

    const zip = await call(["students", studentId, "invoices.zip"]);
    expect(await zip.text()).toBe("PK-fixture");
    expect(zip.headers.get("content-type")).toBe("application/zip");
  });

  it("does not stream a file whose type is not the one the path promises", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>x</html>", { headers: { "Content-Type": "text/html" } })));
    const response = await call(["students", studentId, "invoices.zip"]);
    expect(response.headers.get("content-type")).not.toBe("application/zip");
  });
});
