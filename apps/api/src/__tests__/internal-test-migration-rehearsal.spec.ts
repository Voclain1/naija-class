import * as fs from "node:fs";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createPrismaClient, type PrismaClient } from "@school-kit/db";

// Populated-baseline rehearsal for migration
// 20270302120000_school_internal_test_school (PR #572; maintainer
// amendment 2026-12-13: the migration backfills NOTHING — no school is
// classified automatically from its slug or ai_data_classification).
//
// Shape: a scratch database on the same server CI already proved is the
// production major (scripts/ci/db-init.sh; PostgreSQL 18 in CI), the full
// deployed baseline applied in order (every migration except this PR's —
// 241 at main f23d7b0), fictional schools seeded into that populated
// baseline, then the amended migration applied on top. Assertions:
//   - every pre-existing school record is preserved byte-for-byte on the
//     columns that existed before, and every flag lands `false` —
//     including a FICTIONAL school and slug-pattern schools, which the
//     removed backfill would have flagged;
//   - platform_admin_list_schools() keeps its permissions (EXECUTE for
//     app_user, nothing for PUBLIC, SECURITY DEFINER, pinned search_path)
//     and gains exactly the is_internal_test_school output column;
//   - the documented rollback (recreate the 11th-revision function, drop
//     the column) restores the baseline shape with records intact.
// Fictional fixtures only; no production data, credentials or migration.
// The scratch database is dropped afterwards whatever happens.

const MIGRATION = "20270302120000_school_internal_test_school";
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/db/prisma/migrations");

function migrationDirs(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

function readMigration(name: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, name, "migration.sql"), "utf8");
}

interface SchoolSnapshot {
  id: string;
  name: string;
  slug: string;
  status: string;
  ai_data_classification: string;
  created_at: Date;
}

describe("internal-test migration rehearsal on the populated deployed baseline", () => {
  const runId = Math.random().toString(36).slice(2, 10);
  const scratchDb = `seo572_rehearsal_${runId}`;
  let admin: PrismaClient;
  let db: PrismaClient;
  let baseline: SchoolSnapshot[] = [];
  let baselineFunctionDef = "";

  beforeAll(async () => {
    const directUrl = process.env.DIRECT_URL;
    if (!directUrl) throw new Error("DIRECT_URL is required: the rehearsal needs the migration role to create a scratch database.");
    admin = createPrismaClient(directUrl, { max: 1 });
    await admin.$executeRawUnsafe(`CREATE DATABASE "${scratchDb}"`);
    const scratchUrl = new URL(directUrl);
    scratchUrl.pathname = `/${scratchDb}`;
    db = createPrismaClient(scratchUrl.toString(), { max: 1 });

    // Same preparation production/CI gives a fresh database
    // (infra/postgres/init), with the connect grant naming the scratch DB.
    await db.$executeRawUnsafe(fs.readFileSync(path.join(REPO_ROOT, "infra/postgres/init/01-extensions.sql"), "utf8"));
    await db.$executeRawUnsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
          CREATE ROLE app_user LOGIN PASSWORD 'app_user';
        END IF;
      END $$;
      GRANT CONNECT ON DATABASE "${scratchDb}" TO app_user;
      GRANT USAGE ON SCHEMA public TO app_user;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT USAGE, SELECT ON SEQUENCES TO app_user;
    `);

    // The deployed baseline: every migration except this PR's, in order.
    const baselineMigrations = migrationDirs().filter((name) => name !== MIGRATION);
    expect(baselineMigrations.length).toBe(241);
    for (const name of baselineMigrations) {
      await db.$executeRawUnsafe(readMigration(name));
    }
    // Grants on the tables the baseline created (02-app-role.sql's shape).
    await db.$executeRawUnsafe(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
    `);

    // Fictional populated baseline. The first three are exactly the rows
    // the removed backfill would have flagged: FICTIONAL classification,
    // a test- slug, a db-check- slug. The fourth is an ordinary school.
    await db.$executeRawUnsafe(`
      INSERT INTO schools (id, name, slug, status, ai_data_classification, created_at, updated_at) VALUES
        ('seo572-fictional-${runId}', 'Fictional Pilot (rehearsal)', 'seo572-pilot-${runId}', 'ACTIVE', 'FICTIONAL', now(), now()),
        ('seo572-testslug-${runId}', 'Test Slug School (rehearsal)', 'test-school-${runId}', 'ACTIVE', 'LIVE', now(), now()),
        ('seo572-dbcheck-${runId}', 'Db Check School (rehearsal)', 'db-check-${runId}', 'ACTIVE', 'LIVE', now(), now()),
        ('seo572-ordinary-${runId}', 'Ordinary School (rehearsal)', 'seo572-ordinary-${runId}', 'ACTIVE', 'LIVE', now(), now())
    `);
    baseline = await db.$queryRawUnsafe<SchoolSnapshot[]>(
      `SELECT id, name, slug, status::text AS status, ai_data_classification, created_at
         FROM schools ORDER BY slug`,
    );
    expect(baseline).toHaveLength(4);
    const [fn] = await db.$queryRawUnsafe<{ def: string }[]>(
      `SELECT pg_get_functiondef(oid) AS def FROM pg_proc WHERE proname = 'platform_admin_list_schools'`,
    );
    baselineFunctionDef = fn.def;
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect().catch(() => undefined);
    if (admin) {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${scratchDb}" WITH (FORCE)`).catch(() => undefined);
      await admin.$disconnect().catch(() => undefined);
    }
  });

  async function functionState() {
    const [row] = await db.$queryRawUnsafe<
      { security_definer: boolean; config: string[] | null; app_user_execute: boolean; public_execute: boolean }[]
    >(`
      SELECT p.prosecdef AS security_definer,
             p.proconfig AS config,
             has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user_execute,
             has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute
        FROM pg_proc p WHERE p.proname = 'platform_admin_list_schools'
    `);
    return row;
  }

  it("applies cleanly, backfills nothing, and preserves every school record", async () => {
    const [version] = await db.$queryRawUnsafe<{ major: number }[]>(
      `SELECT current_setting('server_version_num')::int / 10000 AS major`,
    );
    // CI proves the production major (18) in db-init before tests run;
    // a local compose database may lag, so the floor is asserted here and
    // the exact major is part of the CI evidence, not this assertion.
    expect(version.major).toBeGreaterThanOrEqual(16);

    const before = await functionState();
    expect(before).toMatchObject({ security_definer: true, app_user_execute: true, public_execute: false });

    await db.$executeRawUnsafe(readMigration(MIGRATION));

    // No auto-classification: FICTIONAL and slug-pattern schools included,
    // every flag is false and every pre-existing column is untouched.
    const after = await db.$queryRawUnsafe<(SchoolSnapshot & { is_internal_test_school: boolean })[]>(
      `SELECT id, name, slug, status::text AS status, ai_data_classification, created_at,
              is_internal_test_school
         FROM schools ORDER BY slug`,
    );
    expect(after.map(({ is_internal_test_school: _flag, ...rest }) => rest)).toEqual(baseline);
    expect(after.every((row) => row.is_internal_test_school === false)).toBe(true);

    // The column itself: NOT NULL, default false.
    const [column] = await db.$queryRawUnsafe<{ is_nullable: string; column_default: string }[]>(
      `SELECT is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'schools' AND column_name = 'is_internal_test_school'`,
    );
    expect(column).toMatchObject({ is_nullable: "NO", column_default: "false" });

    // Function permissions preserved; roster reads the new column.
    const state = await functionState();
    expect(state).toMatchObject({ security_definer: true, app_user_execute: true, public_execute: false });
    expect(state.config?.join(",")).toContain("search_path=public, pg_temp");
    const roster = await db.$queryRawUnsafe<{ slug: string; is_internal_test_school: boolean }[]>(
      `SELECT slug, is_internal_test_school FROM platform_admin_list_schools() ORDER BY slug`,
    );
    expect(roster).toHaveLength(4);
    expect(roster.every((row) => row.is_internal_test_school === false)).toBe(true);
  }, 120_000);

  it("rolls back to the baseline shape with records intact (documented rollback)", async () => {
    // An operator flag set after deploy is the only state rollback loses;
    // it is recoverable from audit rows, per the migration header.
    await db.$executeRawUnsafe(
      `UPDATE schools SET is_internal_test_school = true WHERE slug = 'test-school-${runId}'`,
    );

    // Documented rollback: drop the 12th-revision function, recreate the
    // 11th revision (captured from the populated baseline above, which is
    // the 20261203120000 definition verbatim), restate grants, drop column.
    await db.$executeRawUnsafe(`DROP FUNCTION platform_admin_list_schools()`);
    await db.$executeRawUnsafe(baselineFunctionDef);
    await db.$executeRawUnsafe(`
      REVOKE ALL ON FUNCTION platform_admin_list_schools() FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION platform_admin_list_schools() TO app_user;
      ALTER TABLE "schools" DROP COLUMN "is_internal_test_school";
    `);

    const restored = await db.$queryRawUnsafe<SchoolSnapshot[]>(
      `SELECT id, name, slug, status::text AS status, ai_data_classification, created_at
         FROM schools ORDER BY slug`,
    );
    expect(restored).toEqual(baseline);
    const state = await functionState();
    expect(state).toMatchObject({ security_definer: true, app_user_execute: true, public_execute: false });
    const roster = await db.$queryRawUnsafe<{ slug: string }[]>(
      `SELECT slug FROM platform_admin_list_schools() ORDER BY slug`,
    );
    expect(roster.map((r) => r.slug)).toEqual(baseline.map((r) => r.slug));
  }, 120_000);
});
