import Redis from "ioredis";
import { afterAll, describe, expect, it } from "vitest";

import {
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
  it("trusts any entry while the user has never been revoked", async () => {
    expect(await isCacheEntryRevoked(redis, row(`u-none-${runId}`, 1))).toBe(false);
    expect(await isCacheEntryRevoked(redis, row(`u-none-${runId}`))).toBe(false);
  });

  it("discards entries resolved before, at or within the skew margin after the revocation, and trusts later ones", async () => {
    const u = `u-mark-${runId}`;
    expect(await revokeUserSessionCache(redis, u, [])).toBe(true);
    const now = Date.now();
    expect(await isCacheEntryRevoked(redis, row(u, now - 5_000))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(u, now + 500))).toBe(true);
    expect(await isCacheEntryRevoked(redis, row(u))).toBe(true); // an entry with no timestamp
    expect(await isCacheEntryRevoked(redis, row(u, now + REVOCATION_SKEW_MARGIN_MS + 1_000))).toBe(false);
  });

  it("only affects the revoked user", async () => {
    await revokeUserSessionCache(redis, `u-a-${runId}`, []);
    expect(await isCacheEntryRevoked(redis, row(`u-b-${runId}`, 1))).toBe(false);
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
