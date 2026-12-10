import { Inject, Injectable, Logger } from "@nestjs/common";
import type Redis from "ioredis";

import { RateLimitError, UpstreamError } from "@school-kit/types";

import { LoginLockoutService, lockoutIdentity } from "../../common/auth/login-lockout.js";
import { REDIS_AUTH_CLIENT } from "../../common/auth/redis-auth.provider.js";

/** One password check at a time per administrator; a slot older than this is abandoned. */
const SLOT_TTL_MS = 15_000;

/**
 * Throttles the administrator's own password re-check that guards high-risk
 * staff actions (suspend, reactivate, admin grants, email change).
 *
 * Built on the existing {@link LoginLockoutService} (escalating locks, sliding
 * hard lock) under its own `staff-reauth` namespace keyed by school and actor,
 * so a stolen session cannot guess the password and a lock here never blocks a
 * real sign-in.
 *
 * Two properties beyond the shared service:
 *  - Attempts are SERIALISED per actor with a short Redis slot. Without it, N
 *    concurrent requests would all pass the lock check before any failure was
 *    counted, so the free-failure budget would be N times larger.
 *  - It FAILS CLOSED. If Redis cannot be reached the action is refused (502
 *    `REAUTH_UNAVAILABLE`); a high-risk action is never allowed unthrottled.
 */
@Injectable()
export class StaffReauthLimiter {
  private readonly log = new Logger(StaffReauthLimiter.name);

  constructor(
    @Inject(REDIS_AUTH_CLIENT) private readonly redis: Redis,
    private readonly lockout: LoginLockoutService,
  ) {}

  /**
   * Runs `verify` (resolves true when the password was right) under the limiter.
   * Returns its result. Throws 429 `LOGIN_LOCKED` / `REAUTH_BUSY` when throttled.
   */
  async attempt(schoolId: string, actorId: string, verify: () => Promise<boolean>): Promise<boolean> {
    const identity = lockoutIdentity("staff-reauth", schoolId, actorId);
    const slotKey = `staff-reauth:slot:${identity}`;
    let held = false;
    try {
      await this.lockout.check(identity);
      const got = await this.redis.set(slotKey, "1", "PX", SLOT_TTL_MS, "NX");
      if (got !== "OK") {
        throw new RateLimitError("REAUTH_BUSY", "Another confirmation is in progress. Try again in a moment.", {
          retryAfterSeconds: 1,
        });
      }
      held = true;
    } catch (e) {
      if (e instanceof RateLimitError) throw e;
      this.log.error(`reauth limiter unavailable: ${(e as Error).message}`);
      throw new UpstreamError("REAUTH_UNAVAILABLE", "Confirmation is temporarily unavailable. Try again shortly.");
    }

    try {
      const ok = await verify();
      try {
        if (ok) await this.lockout.clear(identity);
        else await this.lockout.recordFailure(identity);
      } catch (e) {
        this.log.error(`reauth limiter bookkeeping failed: ${(e as Error).message}`);
        // A wrong password still fails; a right one is not punished for our bookkeeping.
        if (!ok) throw new UpstreamError("REAUTH_UNAVAILABLE", "Confirmation is temporarily unavailable. Try again shortly.");
      }
      return ok;
    } finally {
      if (held) await this.redis.del(slotKey).catch(() => undefined);
    }
  }
}
