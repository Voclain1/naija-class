import { describe, expect, it, vi } from "vitest";

import {
  databaseTimeoutsFromEnv,
  poolMaxFromEnv,
  poolMetricsIntervalFromEnv,
  reportPoolSaturation,
  resolvePoolConfig,
} from "@school-kit/db";

// Pool/timeout configuration is env-driven capacity policy
// (packages/db/src/prisma-client.ts, docs/modules/prisma-7-upgrade.md D3
// update 2026-12-18). These specs pin the parsing and clamping only — no
// database connection is opened, so a bad env value can never be discovered
// for the first time as a production pool of 500 or a 1 ms statement timeout.
describe("poolMaxFromEnv", () => {
  it("defaults to 10 when unset, empty or not a positive whole number", () => {
    expect(poolMaxFromEnv({})).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "" })).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "  " })).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "0" })).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "-5" })).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "10.5" })).toBe(10);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "ten" })).toBe(10);
  });

  it("accepts a positive whole number, trimming whitespace", () => {
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "3" })).toBe(3);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: " 15 " })).toBe(15);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "20" })).toBe(20);
  });

  it("clamps to 50 so two processes can never starve Postgres (200)", () => {
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "50" })).toBe(50);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "51" })).toBe(50);
    expect(poolMaxFromEnv({ DATABASE_POOL_MAX: "500" })).toBe(50);
  });
});

describe("databaseTimeoutsFromEnv", () => {
  it("defaults to statement 30 s, lock 15 s, idle-in-transaction 60 s", () => {
    expect(databaseTimeoutsFromEnv({})).toEqual({
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
    });
  });

  it("falls back to the default per-variable on invalid values", () => {
    expect(
      databaseTimeoutsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "soon",
        DATABASE_LOCK_TIMEOUT_MS: "-1",
        DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "1.5",
      }),
    ).toEqual({
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
    });
  });

  it("treats 0 as an explicit disable (one-off seed/census runs)", () => {
    expect(
      databaseTimeoutsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "0",
        DATABASE_LOCK_TIMEOUT_MS: "0",
        DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "0",
      }),
    ).toEqual({
      statementTimeoutMs: 0,
      lockTimeoutMs: 0,
      idleInTransactionTimeoutMs: 0,
    });
  });

  it("clamps each timeout into its safe range", () => {
    expect(
      databaseTimeoutsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "10",
        DATABASE_LOCK_TIMEOUT_MS: "999999999",
        DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "100",
      }),
    ).toEqual({
      statementTimeoutMs: 1_000,
      lockTimeoutMs: 120_000,
      idleInTransactionTimeoutMs: 5_000,
    });
    expect(
      databaseTimeoutsFromEnv({
        DATABASE_STATEMENT_TIMEOUT_MS: "999999999",
        DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "999999999",
      }),
    ).toMatchObject({
      statementTimeoutMs: 300_000,
      idleInTransactionTimeoutMs: 600_000,
    });
  });
});

describe("poolMetricsIntervalFromEnv", () => {
  it("defaults to 30 s, 0 disables, and clamps the rest", () => {
    expect(poolMetricsIntervalFromEnv({})).toBe(30_000);
    expect(
      poolMetricsIntervalFromEnv({ DATABASE_POOL_METRICS_INTERVAL_MS: "0" }),
    ).toBe(0);
    expect(
      poolMetricsIntervalFromEnv({ DATABASE_POOL_METRICS_INTERVAL_MS: "100" }),
    ).toBe(5_000);
    expect(
      poolMetricsIntervalFromEnv({
        DATABASE_POOL_METRICS_INTERVAL_MS: "999999999",
      }),
    ).toBe(300_000);
    expect(
      poolMetricsIntervalFromEnv({ DATABASE_POOL_METRICS_INTERVAL_MS: "x" }),
    ).toBe(30_000);
  });
});

describe("resolvePoolConfig", () => {
  it("resolves env-only config to the documented defaults", () => {
    expect(resolvePoolConfig({})).toEqual({
      max: 10,
      statementTimeoutMs: 30_000,
      lockTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      poolMetricsIntervalMs: 30_000,
    });
  });

  it("lets explicit options win over env, including 0 = disabled", () => {
    expect(
      resolvePoolConfig(
        { DATABASE_POOL_MAX: "20", DATABASE_STATEMENT_TIMEOUT_MS: "5000" },
        { max: 1, statementTimeoutMs: 0, poolMetricsIntervalMs: 0 },
      ),
    ).toMatchObject({
      max: 1,
      statementTimeoutMs: 0,
      poolMetricsIntervalMs: 0,
    });
  });

  it("clamps an explicit max the same way as the env value", () => {
    expect(resolvePoolConfig({}, { max: 500 }).max).toBe(50);
    expect(resolvePoolConfig({}, { max: 0 }).max).toBe(1);
  });
});

describe("reportPoolSaturation", () => {
  it("stays silent while nobody is waiting, even with a full pool", () => {
    const warn = vi.fn();
    expect(
      reportPoolSaturation(
        { totalCount: 10, idleCount: 0, waitingCount: 0, max: 10 },
        warn,
      ),
    ).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once per sample while callers are queued", () => {
    const warn = vi.fn();
    expect(
      reportPoolSaturation(
        { totalCount: 10, idleCount: 0, waitingCount: 4, max: 10 },
        warn,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("4 waiting");
    expect(warn.mock.calls[0]?.[0]).toContain("10/10");
  });
});
