import { beforeAll, describe, expect, it, vi } from "vitest";

// /robots.txt is per address (docs/technical-seo.md): a school's own host
// gets the school policy with its sitemap named at its CANONICAL address,
// the portal host gets the portal policy. The handler reads only the Host
// and forwarded-proto headers, so it is pinned here at the route level —
// the wiring between host, policy and canonical sitemap line is exactly
// what changed in SEO Sprint 1, and the string builders alone
// (src/lib/school-seo.spec.ts) cannot pin it.

const mockState: { headers: Headers } = { headers: new Headers() };
vi.mock("next/headers", () => ({ headers: async () => mockState.headers }));

let GET: () => Promise<Response>;

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SCHOOL_ADDRESS_DOMAIN = "schoolkit.ng";
  ({ GET } = await import("./route"));
});

async function robotsFor(host: string, proto = "https"): Promise<{ status: number; body: string }> {
  mockState.headers = new Headers({ host, "x-forwarded-proto": proto });
  const res = await GET();
  return { status: res.status, body: await res.text() };
}

describe("GET /robots.txt", () => {
  it("serves the school policy on a school's own address, sitemap at the canonical address", async () => {
    const { status, body } = await robotsFor("greenfield.schoolkit.ng");
    expect(status).toBe(200);
    expect(body).toContain("Allow: /");
    expect(body).toContain("Disallow: /staff");
    expect(body).toContain("Sitemap: https://greenfield.schoolkit.ng/sitemap.xml");
  });

  it("names the canonical address even when the request arrives over http or a forwarded proto", async () => {
    // The Sitemap line must not follow the request's scheme/host — that was
    // the Sprint 1 defect: an http or alias arrival pointed the sitemap at
    // the arrival origin instead of the school's canonical address.
    const { body } = await robotsFor("greenfield.schoolkit.ng", "http");
    expect(body).toContain("Sitemap: https://greenfield.schoolkit.ng/sitemap.xml");
    expect(body).not.toContain("http://greenfield.schoolkit.ng/sitemap.xml");
  });

  it("serves the portal policy on the portal host — a different file from the school one", async () => {
    const { status, body } = await robotsFor("portal.schoolkit.ng");
    expect(status).toBe(200);
    expect(body).toContain("Allow: /school/");
    expect(body).toContain("Allow: /apply/");
    expect(body).toContain("Disallow: /");
    expect(body).toContain("Sitemap: https://portal.schoolkit.ng/sitemap.xml");
    // The intended divergence, pinned: the school policy never carries the
    // portal's allow-list, and the portal policy is not the staff app's
    // robots (a third file, owned by apps/web).
    expect(body).not.toContain("Allow: /staff/login");
  });

  it("keeps SchoolKit's own hosts on the portal policy, not a school's", async () => {
    // "app" is one of the portal's own hosts, never a school code: it gets
    // the portal policy, with the sitemap index named at the request origin
    // (only a school's sitemap line is canonicalised — it names a school).
    const { body } = await robotsFor("app.schoolkit.ng");
    expect(body).toContain("Allow: /school/");
    expect(body).toContain("Sitemap: https://app.schoolkit.ng/sitemap.xml");
  });
});
