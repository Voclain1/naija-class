// Web student session proxy (2026-12-21). Students sign in on the school
// site with school code + admission number + password — the same
// credentials as the app. The API returns a bearer token; it is stored
// ONLY in an httpOnly, host-only cookie here and never reaches page JS,
// mirroring the guardian proxy's handling of sk_portal_session.
//
// Allowlist, not pattern-matching: login, logout, and the read-only /me
// surfaces the student home renders. Fees are deliberately NOT proxied —
// money stays with parents (Voclain, 2026-12-19).

import { NextRequest, NextResponse } from "next/server";

import { clientIpHeaders } from "@/lib/client-ip-signature";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000/api/v1";
const COOKIE_NAME = "sk_student_session";

function isAllowed(segments: string[], method: string): boolean {
  const path = segments.join("/");
  if (method === "POST") return path === "login" || path === "logout" || path === "me/photo";
  if (method === "GET")
    return path === "me" || path === "me/attendance" || path === "me/results";
  return false;
}

async function forward(req: NextRequest, segments: string[]): Promise<NextResponse> {
  if (!isAllowed(segments, req.method)) {
    return NextResponse.json(
      { error: { code: "NOT_FOUND", message: "Not found." } },
      { status: 404 },
    );
  }
  const path = segments.join("/");
  const token = req.cookies.get(COOKIE_NAME)?.value;
  if (path !== "login" && !token) {
    return NextResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Sign in to continue." } },
      { status: 401 },
    );
  }

  try {
    const resp = await fetch(`${API_BASE}/student-portal/${path}`, {
      method: req.method,
      headers: {
        ...(path === "me/photo" ? { "Content-Type": req.headers.get("content-type") ?? "multipart/form-data" } : { "Content-Type": "application/json" }),
        ...clientIpHeaders((name) => req.headers.get(name)),
        ...(token && path !== "login" ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(req.method === "POST" && path === "login"
        ? { body: await req.text() }
        : req.method === "POST" && path === "me/photo"
          ? { body: await req.arrayBuffer() }
          : {}),
    });
    const text = await resp.text();

    if (path === "login" && resp.ok) {
      const body = JSON.parse(text) as {
        student?: unknown;
        school?: unknown;
        token?: string;
      };
      const res = NextResponse.json({ student: body.student, school: body.school });
      if (body.token) {
        res.cookies.set(COOKIE_NAME, body.token, {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/",
        });
      }
      return res;
    }

    const res = new NextResponse(text || null, {
      status: resp.status,
      headers: { "Content-Type": "application/json" },
    });
    if (path === "logout" || resp.status === 401) res.cookies.delete(COOKIE_NAME);
    return res;
  } catch {
    return NextResponse.json(
      {
        error: {
          code: "API_UNREACHABLE",
          message: "We couldn't reach SchoolKit. Please try again shortly.",
        },
      },
      { status: 502 },
    );
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  return forward(req, (await params).path);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  return forward(req, (await params).path);
}
