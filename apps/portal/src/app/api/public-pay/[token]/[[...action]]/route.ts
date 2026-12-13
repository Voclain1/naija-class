import { NextRequest, NextResponse } from "next/server";
import { boundedTransferBody } from "../../../../../lib/bounded-transfer-body";
import { clientIpHeaders } from "@/lib/client-ip-signature";

const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
const uuid = "[0-9a-fA-F-]{36}";
const tokenShape = new RegExp(`^${uuid}\\.[A-Za-z0-9_-]{43}$`);
const currentClaim = new RegExp(`^bank-transfer/claims/${uuid}$`);
const receipt = new RegExp(`^claims/${uuid}/receipt\\.pdf$`);
const claimSubmission = new RegExp(`^bank-transfer/(?:checkouts/${uuid}/claims|claims/${uuid}/resubmit)$`);
// Checkout 2.0 online payment (docs/checkout-v2-api.md): explicit initiation,
// scoped verification, and the verified attempt's receipt. Nothing else.
const onlineStart = /^online$/;
const onlineVerify = new RegExp(`^online/${uuid}/verify$`);
const onlineReceipt = new RegExp(`^online/${uuid}/receipt\\.pdf$`);

type Context = { params: Promise<{ token: string; action?: string[] }> };
const privateHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
function error(status: number, code: string, message: string) {
  return NextResponse.json({ error: { code, message } }, { status, headers: privateHeaders });
}

async function forward(request: NextRequest, { params }: Context) {
  const { token, action = [] } = await params;
  const path = action.join("/");
  const isPdf = receipt.test(path) || onlineReceipt.test(path);
  const isClaim = claimSubmission.test(path);
  const isCheckout = path === "bank-transfer/checkout";
  const isOnline = onlineStart.test(path) || onlineVerify.test(path);
  const isGet = request.method === "GET";
  if (!tokenShape.test(token) || !(isGet ? !path || currentClaim.test(path) || isPdf : isCheckout || isClaim || isOnline)) {
    return error(404, "NOT_FOUND", "Payment link or submission could not be found.");
  }
  const headers = new Headers(clientIpHeaders((name) => request.headers.get(name)));
  let body: ArrayBuffer | undefined;
  try {
    if (!isGet) {
      const contentType = request.headers.get("content-type") ?? "";
      if (!contentType.startsWith(isClaim ? "multipart/form-data;" : "application/json")) {
        return error(400, "INVALID_UPLOAD", "The submission could not be read.");
      }
      const bytes = await boundedTransferBody(request, isCheckout || isOnline ? 4096 : undefined);
      if (bytes === null) return error(413, "FILE_TOO_LARGE", "Proof must be 5 MiB or smaller.");
      body = bytes;
      headers.set("Content-Type", contentType);
      const key = request.headers.get("idempotency-key");
      if (isClaim && key) headers.set("Idempotency-Key", key);
    }
    const upstream = await fetch(`${api}/public/pay/${encodeURIComponent(token)}${path ? `/${path}` : ""}`, {
      method: request.method, cache: "no-store", redirect: "error", headers, body,
    });
    const expected = isPdf && upstream.ok ? "application/pdf" : "application/json";
    const contentType = upstream.headers.get("content-type")?.split(";")[0];
    if (contentType !== expected) return error(502, "UNEXPECTED_RESPONSE", "SchoolKit returned an unexpected response. Try again.");
    const disposition = upstream.headers.get("content-disposition");
    return new NextResponse(upstream.body, { status: upstream.status, headers: {
      ...privateHeaders, "Content-Type": expected, ...(isPdf && upstream.ok && disposition ? { "Content-Disposition": disposition } : {}),
    } });
  } catch {
    return error(502, "UPSTREAM_UNREACHABLE", "Could not reach SchoolKit. Try again.");
  }
}

export const GET = forward;
export const POST = forward;
