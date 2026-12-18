import { createHash } from "node:crypto";

import { Body, Controller, Get, HttpCode, INestApplication, Post } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Throttle, ThrottlerModule } from "@nestjs/throttler";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ClientIpThrottlerGuard, clientIp, clientIpHeader } from "./client-ip-throttler.guard";
import { signClientIp, verifiedForwardedIp } from "./forwarded-client-ip";
import { REDIS_AUTH_CLIENT } from "./redis-auth.provider";
import { rememberThrottleIdentity, staffThrottleIdentity } from "./throttle-identity";

// Per-client throttling behind Fly's proxy (client-ip-throttler.guard.ts).

@Controller("probe")
class ProbeController {
  @Get()
  @Throttle({ default: { ttl: 60000, limit: 2 } })
  probe() {
    return { ok: true };
  }
}

describe("clientIp", () => {
  it("prefers the address Fly's proxy reports, and falls back to the socket where there is none", () => {
    expect(clientIp({ headers: { "fly-client-ip": " 102.89.1.7 " }, ip: "fdaa::1" })).toBe("102.89.1.7");
    expect(clientIp({ headers: { "fly-client-ip": ["102.89.1.8"] }, ip: "fdaa::1" })).toBe("102.89.1.8");
    expect(clientIp({ headers: {}, ip: "127.0.0.1" })).toBe("127.0.0.1");
    expect(clientIp({ headers: { "fly-client-ip": "" }, socket: { remoteAddress: "::1" } })).toBe("::1");
  });

  it("reads the header CLIENT_IP_HEADER names when self-hosted, and then ignores Fly-Client-IP", () => {
    expect(clientIpHeader({})).toBe("fly-client-ip");
    expect(clientIpHeader({ CLIENT_IP_HEADER: " X-Real-IP " })).toBe("x-real-ip");
    const header = clientIpHeader({ CLIENT_IP_HEADER: "x-real-ip" });
    // A caller sending Fly-Client-IP to a self-hosted API must not choose its own key.
    const forged = { headers: { "fly-client-ip": "1.2.3.4", "x-real-ip": "102.89.1.9" }, ip: "172.18.0.5" };
    expect(clientIp(forged, {}, header)).toBe("102.89.1.9");
    expect(clientIp({ headers: { "fly-client-ip": "1.2.3.4" }, ip: "172.18.0.5" }, {}, header)).toBe("172.18.0.5");
  });
});

describe("ClientIpThrottlerGuard over HTTP", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ name: "default", ttl: 60000, limit: 200 }] })],
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: ClientIpThrottlerGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const from = (ip: string) => request(app.getHttpServer()).get("/probe").set("Fly-Client-IP", ip);

  it("two families behind the same proxy each get their own limit", async () => {
    // Every request arrives from the same socket (the test client) — exactly
    // what Fly's proxy looks like to the app. Only Fly-Client-IP differs.
    await from("102.89.0.1").expect(200);
    await from("102.89.0.1").expect(200);
    await from("102.89.0.1").expect(429);

    // A different family is unaffected by the first one's spent limit.
    await from("102.89.0.2").expect(200);
    await from("102.89.0.2").expect(200);
  });
});

// ---------------------------------------------------------------------------
// The portal's forwarded address (forwarded-client-ip.ts, 2026-10-05)
// ---------------------------------------------------------------------------
const SECRET = "0123456789abcdef0123456789abcdef";
const NOW = 1_790_000_000;
const signed = (ip: string, ts = NOW, secret = SECRET) => ({
  "x-sk-client-ip": ip,
  "x-sk-client-ip-ts": String(ts),
  "x-sk-client-ip-sig": signClientIp(secret, ip, ts),
});

describe("verifiedForwardedIp", () => {
  it("matches the vector the portal's own spec pins — the two servers must agree", () => {
    expect(signClientIp(SECRET, "102.89.4.20", NOW)).toBe(
      "6282c451db4ca0ef333188d0633a17f3ab1f94ab97d61eb7b636b9894be88c13",
    );
  });

  it("trusts a fresh, correctly signed address", () => {
    expect(verifiedForwardedIp(signed("102.89.4.20"), SECRET, NOW + 10)).toBe("102.89.4.20");
  });

  it("ignores everything else: no secret, short secret, unsigned, wrong key, tampered, stale, from the future", () => {
    const h = signed("102.89.4.20");
    expect(verifiedForwardedIp(h, undefined, NOW)).toBeNull();
    expect(verifiedForwardedIp(h, "too-short", NOW)).toBeNull();
    expect(verifiedForwardedIp({ "x-sk-client-ip": "102.89.4.20" }, SECRET, NOW)).toBeNull();
    expect(verifiedForwardedIp(signed("102.89.4.20", NOW, "f".repeat(32)), SECRET, NOW)).toBeNull();
    expect(verifiedForwardedIp({ ...h, "x-sk-client-ip": "102.89.4.21" }, SECRET, NOW)).toBeNull();
    expect(verifiedForwardedIp(h, SECRET, NOW + 301)).toBeNull();
    expect(verifiedForwardedIp(h, SECRET, NOW - 301)).toBeNull();
    expect(verifiedForwardedIp({ ...h, "x-sk-client-ip-sig": "not-hex" }, SECRET, NOW)).toBeNull();
  });

  it("clientIp prefers a verified forwarded address, and falls back to Fly-Client-IP otherwise", () => {
    const viaPortal = { headers: { "fly-client-ip": "76.76.21.21", ...signed("102.89.4.20") } };
    expect(clientIp(viaPortal, { secret: SECRET, nowSeconds: NOW })).toBe("102.89.4.20");
    expect(clientIp(viaPortal, { secret: undefined, nowSeconds: NOW })).toBe("76.76.21.21");
    const forged = { headers: { "fly-client-ip": "76.76.21.21", "x-sk-client-ip": "1.2.3.4" } };
    expect(clientIp(forged, { secret: SECRET, nowSeconds: NOW })).toBe("76.76.21.21");
  });
});

describe("ClientIpThrottlerGuard over HTTP — families behind the portal's server", () => {
  let app: INestApplication;
  const previous = process.env.PORTAL_PROXY_SECRET;

  beforeAll(async () => {
    process.env.PORTAL_PROXY_SECRET = SECRET;
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ throttlers: [{ name: "default", ttl: 60000, limit: 200 }] })],
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: ClientIpThrottlerGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (previous === undefined) delete process.env.PORTAL_PROXY_SECRET;
    else process.env.PORTAL_PROXY_SECRET = previous;
  });

  // Every request arrives from Vercel (one Fly-Client-IP), as portal traffic does.
  const viaPortal = (headers: Record<string, string>) => {
    const r = request(app.getHttpServer()).get("/probe").set("Fly-Client-IP", "76.76.21.99");
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r;
  };
  const now = () => Math.floor(Date.now() / 1000);

  it("two families signed in through the portal each get their own limit", async () => {
    const family = (ip: string) => viaPortal(signed(ip, now()));
    await family("102.89.9.1").expect(200);
    await family("102.89.9.1").expect(200);
    await family("102.89.9.1").expect(429);
    await family("102.89.9.2").expect(200);
    await family("102.89.9.2").expect(200);
  });

  it("an unsigned forwarded address buys nothing: it is keyed on the proxy, as before", async () => {
    await viaPortal({ "x-sk-client-ip": "9.9.9.1" }).expect(200);
    await viaPortal({ "x-sk-client-ip": "9.9.9.2" }).expect(200);
    await viaPortal({ "x-sk-client-ip": "9.9.9.3" }).expect(429);
  });
});

// ---------------------------------------------------------------------------
// Rekeying for a big school behind one NAT (Sprint A slice 1)
// ---------------------------------------------------------------------------
//
// Every request below arrives from ONE Fly-Client-IP — the school router.
// Identity entries are seeded the way AuthGuard writes them after verifying
// a session (throttle-identity.ts); the fake Redis stands in for the auth
// Redis both the guard and the identity record use.

class FakeRedis {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async set(key: string, value: string): Promise<"OK"> {
    this.store.set(key, value);
    return "OK";
  }
}

@Controller("staff-probe")
class StaffProbeController {
  @Get()
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  probe() {
    return { ok: true };
  }
}

@Controller("auth")
class LoginProbeController {
  @Post("login")
  @HttpCode(200)
  @Throttle({ default: { ttl: 60000, limit: 10 }, ip: { ttl: 60000, limit: 600 } })
  login(@Body() body: { email?: string }) {
    return { ok: true, email: body.email };
  }
}

describe("ClientIpThrottlerGuard over HTTP — 150 staff behind one NAT", () => {
  let app: INestApplication;
  const redis = new FakeRedis();
  const NAT = "102.89.50.1";
  const tokenFor = (n: number) => `staff-token-${n}`;

  beforeAll(async () => {
    // Seed verified-session identities exactly as AuthGuard records them.
    for (let n = 0; n < 150; n++) {
      const hash = createHash("sha256").update(tokenFor(n)).digest("hex");
      await rememberThrottleIdentity(
        redis as never,
        hash,
        staffThrottleIdentity("school-1", `user-${n}`),
      );
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [
            { name: "default", ttl: 60000, limit: 200 },
            { name: "ip", ttl: 60000, limit: 12_000 },
          ],
        }),
      ],
      controllers: [StaffProbeController, LoginProbeController],
      providers: [
        { provide: APP_GUARD, useClass: ClientIpThrottlerGuard },
        { provide: REDIS_AUTH_CLIENT, useValue: redis },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  const asStaff = (n: number) =>
    request(app.getHttpServer())
      .get("/staff-probe")
      .set("Fly-Client-IP", NAT)
      .set("Authorization", `Bearer ${tokenFor(n)}`);

  it("150 distinct staff on one address each get their own bucket", async () => {
    // Two requests each = 300 from one address on one route: far past the
    // old shared 200/min (and past this route's 5/min if it were shared),
    // but only 2 of each person's own 5.
    for (let n = 0; n < 150; n++) {
      await asStaff(n).expect(200);
      await asStaff(n).expect(200);
    }
  });

  it("one staff member abusing the route is blocked, colleagues are not", async () => {
    // user-0 has spent 2 of 5 above.
    await asStaff(0).expect(200);
    await asStaff(0).expect(200);
    await asStaff(0).expect(200);
    await asStaff(0).expect(429);
    // Same address, different person: unaffected.
    await asStaff(1).expect(200);
  });

  it("a forged or rotated token earns no bucket: it is keyed on the address", async () => {
    const forged = (n: number) =>
      request(app.getHttpServer())
        .get("/staff-probe")
        .set("Fly-Client-IP", "102.89.50.2")
        .set("Authorization", `Bearer invented-token-${n}`);
    for (let n = 0; n < 5; n++) await forged(n).expect(200);
    await forged(99).expect(429);
  });

  it("login: one account is capped at 10/min, other accounts on the same address are not", async () => {
    const login = (email: string) =>
      request(app.getHttpServer())
        .post("/auth/login")
        .set("Fly-Client-IP", NAT)
        .send({ email, password: "wrong" });
    for (let n = 0; n < 10; n++) await login("ada@school.example").expect(200);
    await login("ada@school.example").expect(429);
    // The eleventh teacher signing in that minute is a different account.
    for (let n = 0; n < 10; n++) await login("bola@school.example").expect(200);
    await login("bola@school.example").expect(429);
  });
});

describe("ClientIpThrottlerGuard over HTTP — the per-address ceiling", () => {
  let app: INestApplication;
  const redis = new FakeRedis();

  beforeAll(async () => {
    for (let n = 0; n < 20; n++) {
      const hash = createHash("sha256").update(`ceiling-token-${n}`).digest("hex");
      await rememberThrottleIdentity(
        redis as never,
        hash,
        staffThrottleIdentity("school-1", `ceiling-user-${n}`),
      );
    }
    const moduleRef = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [
            { name: "default", ttl: 60000, limit: 200 },
            // Small ceiling so the test can reach it; production is 12,000.
            { name: "ip", ttl: 60000, limit: 10 },
          ],
        }),
      ],
      controllers: [StaffProbeController],
      providers: [
        { provide: APP_GUARD, useClass: ClientIpThrottlerGuard },
        { provide: REDIS_AUTH_CLIENT, useValue: redis },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it("many identities from one address still meet the ceiling; another address does not", async () => {
    const asUser = (n: number, ip: string) =>
      request(app.getHttpServer())
        .get("/staff-probe")
        .set("Fly-Client-IP", ip)
        .set("Authorization", `Bearer ceiling-token-${n}`);
    for (let n = 0; n < 10; n++) await asUser(n, "102.89.60.1").expect(200);
    await asUser(10, "102.89.60.1").expect(429);
    await asUser(10, "102.89.60.2").expect(200);
  });
});
