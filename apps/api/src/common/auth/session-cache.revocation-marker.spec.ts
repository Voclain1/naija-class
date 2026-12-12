import Redis from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import {
  getCachedSession,
  setCachedSession,
  isCacheEntryRevoked,
  revokeUserSessionCache,
  REVOCATION_SKEW_MARGIN_MS,
  type CachedSessionRow,
} from "./session-cache";

const redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379");
const runId = Math.random().toString(36).slice(2, 8);
const row = (userId: string, resolvedAt?: number): CachedSessionRow => ({
  session_id: "s",
  user_id: userId,
  school_id: "sc",
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  user_is_active: true,
  resolved_at: resolvedAt,
});

afterAll(async () => {
  const keys = await redis.keys(`*${runId}*`);
  if (keys.length) await redis.del(...keys);
  redis.disconnect();
});

describe("revocation marker", () => {
  it("treats legacy and old entries as misses without a revocation marker", async () => {
    const user = `u-none-${runId}`;
    const token = `token-none-${runId}`;
    await redis.set(`session:${token}`, JSON.stringify(row(user)), "EX", 30);
    expect(await getCachedSession(redis, token)).toBeNull();
    expect(await isCacheEntryRevoked(redis, row(user))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(user, Date.now() - 60_000))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(user, Date.now()))).toBe(false);
  });

  it("rejects a delayed repopulation after marker expiry and accepts a fresh lookup", async () => {
    const user = `u-repopulate-${runId}`;
    const token = `token-repopulate-${runId}`;
    const old = row(user, Date.now() - 120_001);
    await revokeUserSessionCache(redis, user, []);
    await redis.pexpire(`session-revoked:${user}`, 1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await redis.get(`session-revoked:${user}`)).toBeNull();
    await setCachedSession(redis, token, old);
    expect(await getCachedSession(redis, token)).toBeNull();
    await setCachedSession(redis, token, row(user, Date.now() - 10_000));
    expect(await getCachedSession(redis, token)).not.toBeNull();
    expect(await redis.pttl(`session:${token}`)).toBeLessThanOrEqual(20_000);
  });

  it("discards entries resolved before, at or within the skew margin after the revocation, and trusts later ones", async () => {
    const u = `u-mark-${runId}`;
    expect(await revokeUserSessionCache(redis, u, [])).toBe(true);
    const now = Date.now();
    expect(await isCacheEntryRevoked(redis, row(u, now - 5_000))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(u, now + 500))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(u))).toBe(true); // an entry with no timestamp
    await redis.set(`session-revoked:${u}`, String(now - REVOCATION_SKEW_MARGIN_MS - 1), "EX", 120);
    expect(await isCacheEntryRevoked(redis, row(u, now))).toBe(false);
  });

  it("only affects the revoked user", async () => {
    await revokeUserSessionCache(redis, `u-a-${runId}`, []);
    expect(await isCacheEntryRevoked(redis, row(`u-b-${runId}`, Date.now()))).toBe(false);
  });

  it("expires, so it cannot slow the cache forever", async () => {
    const u = `u-ttl-${runId}`;
    await revokeUserSessionCache(redis, u, []);
    const ttl = await redis.ttl(`session-revoked:${u}`);
    expect(ttl).toBeGreaterThan(30); // longer than an entry can live
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it("reports failure instead of throwing when Redis cannot be reached", async () => {
    const dead = new Redis({ host: "127.0.0.1", port: 1, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    dead.on("error", () => undefined);
    expect(await revokeUserSessionCache(dead, "u", ["h"])).toBe(false);
    dead.disconnect();
  });
});
