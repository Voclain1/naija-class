import Redis from "ioredis";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { LoginLockoutService, lockoutIdentity } from "../../common/auth/login-lockout";
import { StaffReauthLimiter } from "./staff-reauth-limiter";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
const runId = Math.random().toString(36).slice(2, 8);
let n = 0;
const ids = () => ({ school: `school-${runId}`, actor: `actor-${runId}-${n++}` });
const limiter = () => new StaffReauthLimiter(redis, new LoginLockoutService(redis));
const wrong = async () => false;
const right = async () => true;

afterAll(async () => {
  const keys = await redis.keys(`*${runId}*`);
  if (keys.length) await redis.del(...keys);
  redis.disconnect();
});

describe("StaffReauthLimiter", () => {
  beforeEach(() => void 0);

  it("allows the free failures, then locks the next attempt with a retry time", async () => {
    const { school, actor } = ids();
    const l = limiter();
    for (let i = 0; i < 5; i++) expect(await l.attempt(school, actor, wrong)).toBe(false);
    expect(await l.attempt(school, actor, wrong)).toBe(false); // 6th is allowed, sets the 5s lock
    await expect(l.attempt(school, actor, right)).rejects.toMatchObject({
      code: "LOGIN_LOCKED",
      httpStatus: 429,
      details: { retryAfterSeconds: expect.any(Number) },
    });
  });

  it("never runs the verifier while locked, so the right password cannot get through a lock", async () => {
    const { school, actor } = ids();
    const l = limiter();
    for (let i = 0; i < 6; i++) await l.attempt(school, actor, wrong);
    let ran = false;
    await expect(l.attempt(school, actor, async () => ((ran = true), true))).rejects.toMatchObject({ code: "LOGIN_LOCKED" });
    expect(ran).toBe(false);
  });

  it("recovers when the lock expires, and a success resets the count", async () => {
    const { school, actor } = ids();
    const l = limiter();
    for (let i = 0; i < 6; i++) await l.attempt(school, actor, wrong);
    await redis.del(`login-lockout:lock:${lockoutIdentity("staff-reauth", school, actor)}`); // the lock timing out
    expect(await l.attempt(school, actor, right)).toBe(true);
    expect(await redis.get(`login-lockout:fail:${lockoutIdentity("staff-reauth", school, actor)}`)).toBeNull();
    for (let i = 0; i < 5; i++) expect(await l.attempt(school, actor, wrong)).toBe(false); // fresh budget
  });

  it("keeps each administrator and each school separate, and separate from sign-in", async () => {
    const a = ids();
    const b = ids();
    const l = limiter();
    for (let i = 0; i < 6; i++) await l.attempt(a.school, a.actor, wrong);
    await expect(l.attempt(a.school, a.actor, right)).rejects.toMatchObject({ code: "LOGIN_LOCKED" });
    expect(await l.attempt(a.school, b.actor, right)).toBe(true);
    expect(await l.attempt(`other-${a.school}`, a.actor, right)).toBe(true);
    expect(await redis.keys("login-lockout:*:staff-reauth:*student*")).toEqual([]);
  });

  it("serialises concurrent attempts: a burst cannot widen the free-failure budget", async () => {
    const { school, actor } = ids();
    const l = limiter();
    let inFlight = 0;
    let peak = 0;
    const slowWrong = async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 40));
      inFlight--;
      return false;
    };
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => l.attempt(school, actor, slowWrong)));
    expect(peak).toBe(1);
    const ran = results.filter((r) => r.status === "fulfilled").length;
    expect(ran).toBeLessThanOrEqual(2); // the rest were refused as busy or locked
    for (const r of results.filter((r) => r.status === "rejected")) {
      expect(["REAUTH_BUSY", "LOGIN_LOCKED"]).toContain((r as PromiseRejectedResult).reason.code);
    }
  });

  it("releases the slot after a verifier error, so one crash does not block the administrator", async () => {
    const { school, actor } = ids();
    const l = limiter();
    await expect(l.attempt(school, actor, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await l.attempt(school, actor, right)).toBe(true);
  });

  it("the hard lock does not slide: poking it cannot extend the administrator's lockout", async () => {
    const { school, actor } = ids();
    const l = limiter();
    const lockKey = `login-lockout:lock:${lockoutIdentity("staff-reauth", school, actor)}`;
    await redis.set(lockKey, "hard", "EX", 800);
    await expect(l.attempt(school, actor, right)).rejects.toMatchObject({
      code: "LOGIN_LOCKED",
      details: { retryAfterSeconds: expect.any(Number) },
    });
    const ttl = await redis.ttl(lockKey);
    expect(ttl).toBeLessThanOrEqual(800);
    expect(ttl).toBeGreaterThan(700);
  });

  it("release never deletes another holder's slot", async () => {
    const { school, actor } = ids();
    const l = limiter();
    const slotKey = `staff-reauth:slot:${lockoutIdentity("staff-reauth", school, actor)}`;
    // Simulate the slot expiring mid-verify and a second holder taking it.
    const ok = await l.attempt(school, actor, async () => {
      await redis.set(slotKey, "second-holder", "PX", 60_000);
      return true;
    });
    expect(ok).toBe(true);
    expect(await redis.get(slotKey)).toBe("second-holder");
    await redis.del(slotKey);
  });

  it("fails closed when Redis is down: refuses, and never runs the verifier", async () => {
    const dead = new Redis({ host: "127.0.0.1", port: 1, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on("error", () => undefined);
    const l = new StaffReauthLimiter(dead, new LoginLockoutService(dead));
    let ran = false;
    await expect(l.attempt("s", "a", async () => ((ran = true), true))).rejects.toMatchObject({ code: "REAUTH_UNAVAILABLE" });
    expect(ran).toBe(false);
    dead.disconnect();
  });
});
