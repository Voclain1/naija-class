import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

import { Prisma, PrismaClient } from "./generated/prisma/client.js";

// Every PrismaClient in the repo is built here (Prisma 7,
// docs/modules/prisma-7-upgrade.md). Since 7 a client needs a driver adapter,
// and the connection pool is node-postgres's, configured below, not through
// `connection_limit` / `pool_timeout` in the URL (Prisma 7 ignores those).
//
// Pool sizing (2026-12-18, big-school readiness audit): the old default of 3
// was Prisma 5's default for a 1-vCPU Fly machine (2 × CPUs + 1), kept
// unchanged through the Prisma 7 upgrade (D3) as a deliberate non-decision.
// Production is now Postgres on the VPS beside the API
// (infra/vps/docker-compose.yml: max_connections=200, 6 vCPU / 12 GB,
// shared_buffers 1 GB), and every tenant request holds one pooled connection
// for a whole interactive transaction (withTenant), role check included.
// Three connections serialise a whole school behind a handful of in-flight
// requests; the database itself is nowhere near its ceiling.
//
// Connection budget at the new default: exactly two long-lived processes
// build a client from api.env — the API (HTTP + in-process BullMQ workers)
// and the render worker — so DATABASE_POOL_MAX is spent twice, not once.
// 2 × 10 = 20 of 200, leaving room for migrations, the ops/backup container,
// psql sessions and Postgres's own superuser reserve, with BetGenius on its
// own database that this Postgres never serves (compose: other projects
// cannot reach it). 10 is a first step, not a sized optimum: raise it via
// DATABASE_POOL_MAX (15, then 20) only against the saturation warnings below
// and VPS CPU/RAM, because past roughly 2 × vCPU *active* queries the extra
// connections queue inside Postgres instead of in the pool, and each one
// carries work_mem-sized memory when it sorts or hashes. The clamp at 50
// keeps a fat-fingered env value (2 × 50 = 100) from ever starving
// migrations and admin sessions out of the 200.
export const DEFAULT_POOL_MAX = 10;
export const MAX_POOL_MAX = 50;
export const POOL_ACQUIRE_TIMEOUT_MS = 10_000;
export const POOL_IDLE_TIMEOUT_MS = 300_000;

/**
 * Pool size: `DATABASE_POOL_MAX` when it is a positive whole number, clamped
 * to MAX_POOL_MAX, else DEFAULT_POOL_MAX. Applies per process — the API and
 * the render worker share api.env, so production spends it twice.
 */
export function poolMaxFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DATABASE_POOL_MAX?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_POOL_MAX;
  const n = Number(raw);
  if (n < 1) return DEFAULT_POOL_MAX;
  return Math.min(n, MAX_POOL_MAX);
}

// Session-level Postgres timeouts, sent in the startup packet by pg
// (statement_timeout / lock_timeout / idle_in_transaction_session_timeout in
// PoolConfig), so they apply to every connection this pool opens and survive
// pool recycling. They are defaults, not straitjackets: a transaction that
// legitimately needs longer can `SET LOCAL statement_timeout = ...` (the
// same transaction-local mechanism withTenant uses for the school GUC), and
// 0 in the env var disables a timeout entirely for a one-off script run.
//
// Why these numbers, against withTenant's budgets (5 s default interactive
// transaction, explicit overrides up to 60 s):
// - statement_timeout 30 s: no single statement in an interactive request
//   should run anywhere near this; it exists to kill the runaway aggregate /
//   accidental cross join / lock wait that would otherwise hold a pooled
//   connection until the transaction budget notices. It also bounds lock
//   waits, which count toward it.
// - lock_timeout 15 s: deliberately under statement_timeout so a lock queue
//   fails as a lock timeout (55P03, recognisable, retryable by the caller)
//   rather than a generic statement timeout. A holder is itself bounded by
//   its transaction budget, so waiting longer than this means queueing
//   behind several holders — e.g. parallel invoice-generation runs on the
//   term-wide advisory lock. If that workflow is ever parallelised on
//   purpose, raise this in env rather than in code.
// - idle_in_transaction_session_timeout 60 s: a transaction sitting idle
//   holds its connection and its row locks while doing no database work —
//   the whole-request-transaction shape means an awaited email/SMS/AI call
//   inside withTenant does exactly that. 60 s matches the largest explicit
//   transaction budget in the API, so it only fires on a holder Prisma
//   would have failed anyway, and frees the connection sooner.
//
// Migrations are NOT affected: the Prisma CLI connects via DIRECT_URL from
// packages/db/prisma.config.ts and never builds a client here. The seed and
// the census scripts do build one, so a manual run that legitimately needs
// a longer statement sets the env var to 0 for that run.
//
// One caveat: pg parses the connection string over the config object, so a
// `statement_timeout` / `lock_timeout` /
// `idle_in_transaction_session_timeout` (or `options=-c ...`) parameter in
// DATABASE_URL would silently override these. Keep timeouts out of the URL.
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

// How often each process samples its pool and warns if requests are waiting
// for a connection. 0 disables the sampler.
export const DEFAULT_POOL_METRICS_INTERVAL_MS = 30_000;

export interface DatabaseTimeouts {
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
}

function timeoutFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultMs: number,
  minMs: number,
  maxMs: number,
): number {
  const raw = env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return defaultMs;
  const n = Number(raw);
  if (n === 0) return 0; // explicit disable, e.g. a one-off script run
  return Math.min(Math.max(n, minMs), maxMs);
}

export function databaseTimeoutsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): DatabaseTimeouts {
  return {
    statementTimeoutMs: timeoutFromEnv(
      env,
      "DATABASE_STATEMENT_TIMEOUT_MS",
      DEFAULT_STATEMENT_TIMEOUT_MS,
      1_000,
      300_000,
    ),
    lockTimeoutMs: timeoutFromEnv(
      env,
      "DATABASE_LOCK_TIMEOUT_MS",
      DEFAULT_LOCK_TIMEOUT_MS,
      1_000,
      120_000,
    ),
    idleInTransactionTimeoutMs: timeoutFromEnv(
      env,
      "DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS",
      DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      5_000,
      600_000,
    ),
  };
}

export function poolMetricsIntervalFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return timeoutFromEnv(
    env,
    "DATABASE_POOL_METRICS_INTERVAL_MS",
    DEFAULT_POOL_METRICS_INTERVAL_MS,
    5_000,
    300_000,
  );
}

export interface CreatePrismaClientOptions {
  /** Pool size; defaults to poolMaxFromEnv(). Clamped like the env value. */
  max?: number;
  /** Per-client timeout overrides; 0 disables. Default: env, then defaults. */
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
  /** Saturation-sampler period; 0 disables. Default: env, then 30 s. */
  poolMetricsIntervalMs?: number;
  log?: Prisma.LogDefinition[];
}

export interface ResolvedPoolConfig extends DatabaseTimeouts {
  max: number;
  poolMetricsIntervalMs: number;
}

/** Pure resolution of env + options, so the parsing/clamping is testable. */
export function resolvePoolConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: CreatePrismaClientOptions = {},
): ResolvedPoolConfig {
  const timeouts = databaseTimeoutsFromEnv(env);
  const clampMax = (n: number) =>
    Math.min(Math.max(Math.floor(n), 1), MAX_POOL_MAX);
  return {
    max:
      options.max !== undefined && Number.isFinite(options.max)
        ? clampMax(options.max)
        : poolMaxFromEnv(env),
    statementTimeoutMs: options.statementTimeoutMs ?? timeouts.statementTimeoutMs,
    lockTimeoutMs: options.lockTimeoutMs ?? timeouts.lockTimeoutMs,
    idleInTransactionTimeoutMs:
      options.idleInTransactionTimeoutMs ?? timeouts.idleInTransactionTimeoutMs,
    poolMetricsIntervalMs:
      options.poolMetricsIntervalMs ?? poolMetricsIntervalFromEnv(env),
  };
}

export interface PoolStats {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  max: number;
}

type PoolStatsSource = Pick<Pool, "totalCount" | "idleCount" | "waitingCount">;

export function poolStats(pool: PoolStatsSource, max: number): PoolStats {
  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    max,
  };
}

/**
 * One saturation sample: warn only while callers are actually queued for a
 * connection. A full pool with nobody waiting is healthy use, not an alert;
 * waitingCount > 0 sustained across samples is the signal to raise
 * DATABASE_POOL_MAX (or find the transaction holding connections open).
 */
export function reportPoolSaturation(
  stats: PoolStats,
  warn: (message: string) => void = console.warn,
): boolean {
  if (stats.waitingCount < 1) return false;
  warn(
    `db pool saturated: ${stats.waitingCount} waiting, ` +
      `${stats.totalCount}/${stats.max} connections open, ` +
      `${stats.idleCount} idle (pid ${process.pid}) — ` +
      `consider raising DATABASE_POOL_MAX stepwise or shortening ` +
      `transactions that hold a connection`,
  );
  return true;
}

function startPoolSaturationSampler(
  pool: Pool,
  config: ResolvedPoolConfig,
): void {
  if (config.poolMetricsIntervalMs <= 0) return;
  const timer = setInterval(() => {
    if (pool.ended) {
      clearInterval(timer);
      return;
    }
    reportPoolSaturation(poolStats(pool, config.max));
  }, config.poolMetricsIntervalMs);
  // Never keep a script, test worker or shutting-down API alive for metrics.
  timer.unref();
}

export function createPrismaClient(
  connectionString: string,
  options: CreatePrismaClientOptions = {},
): PrismaClient {
  const config = resolvePoolConfig(process.env, options);
  // We own the pool (instead of handing PrismaPg a config) so saturation is
  // observable: pg's totalCount/idleCount/waitingCount are the metric, no
  // new dependency. `pg` is already a direct dependency of this package.
  const pool = new Pool({
    connectionString,
    max: config.max,
    connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS,
    idleTimeoutMillis: POOL_IDLE_TIMEOUT_MS,
    // 0 means "not sent", i.e. Postgres's own default (off) — pg only puts
    // truthy values in the startup packet.
    statement_timeout: config.statementTimeoutMs || undefined,
    lock_timeout: config.lockTimeoutMs || undefined,
    idle_in_transaction_session_timeout:
      config.idleInTransactionTimeoutMs || undefined,
    // Shows in pg_stat_activity so an operator can attribute connections to
    // this app (a URL application_name still wins, as with the timeouts).
    fallback_application_name: "schoolkit-db",
  });
  startPoolSaturationSampler(pool, config);
  const adapter = new PrismaPg(pool, {
    // Without this, $disconnect() leaves our pool open and a script hangs
    // until the 300 s idle timeout reaps its connections.
    disposeExternalPool: true,
    // The adapter already attaches an 'error' listener for idle clients
    // (an unhandled pool 'error' would crash the process); this only adds
    // visibility. Message only — never the connection string.
    onPoolError: (err) => {
      console.warn(`db pool idle-client error (pid ${process.pid}): ${err.message}`);
    },
  });
  return new PrismaClient({ adapter, ...(options.log ? { log: options.log } : {}) });
}
