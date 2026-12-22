import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createPrismaClient, type PrismaClient } from "@school-kit/db";
import { expect, it } from "vitest";

const root = resolve(__dirname, "../../../..");
const dir = join(root, "packages/db/prisma/migrations");
const target = "20270319120000_presence_extensions";
const migration = (name: string) => readFileSync(join(dir, name, "migration.sql"), "utf8");

it("upgrades a populated PostgreSQL 18 baseline without changing card or academic history", async () => {
  const source = new URL(process.env.DIRECT_URL ?? "");
  if (!["localhost", "127.0.0.1", "[::1]"].includes(source.hostname)) throw new Error("Use the isolated local PostgreSQL test service.");
  const name = `presence_rehearsal_${randomUUID().replaceAll("-", "")}`;
  const admin = createPrismaClient(source.toString(), { max: 1 });
  let db: PrismaClient | undefined;
  let created = false;
  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    created = true;
    source.pathname = `/${name}`;
    db = createPrismaClient(source.toString(), { max: 1 });
    const [version] = await db.$queryRaw<{ version: number }[]>`SELECT current_setting('server_version_num')::int AS version`;
    expect(Math.floor(version!.version / 10000)).toBe(18);
    await db.$executeRawUnsafe(readFileSync(join(root, "infra/postgres/init/01-extensions.sql"), "utf8"));
    await db.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO app_user;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_user;`);
    const baseline = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name < target)
      .map((entry) => entry.name).sort();
    expect(baseline.at(-1)).toBe("20270318120000_smart_attendance");
    for (const name of baseline) await db.$executeRawUnsafe(migration(name));
    await db.$executeRawUnsafe(`
      INSERT INTO schools (id, name, slug, status, created_at, updated_at)
        SELECT 'fiction-school-'||n, 'Fictional Presence Academy '||n, 'fiction-presence-'||n, 'ACTIVE', now(), now()
        FROM generate_series(1, 24) n;
      INSERT INTO students (id, school_id, admission_number, first_name, last_name, date_of_birth, gender, updated_at)
        SELECT 'fiction-student-'||n, 'fiction-school-1', 'FICTION-'||n, 'Fictional', 'Pupil', '2014-01-01', 'FEMALE', now()
        FROM generate_series(1, 1200) n;
      INSERT INTO academic_years (id, school_id, label, start_date, end_date, updated_at)
        VALUES ('fixture-year', 'fiction-school-1', 'Fixture academic year', '2026-09-01', '2027-07-31', now());
      INSERT INTO id_cards (id, school_id, holder_kind, student_id, academic_year_id, card_number, issued_by)
        SELECT 'fixture-card-'||n, 'fiction-school-1', 'STUDENT', 'fiction-student-'||n, 'fixture-year', 'FIXTURE-'||n, 'fiction-actor'
        FROM generate_series(1, 1200) n;
      INSERT INTO attendance_records (id, school_id, student_id, class_arm_id, term_id, date, status, marked_by, updated_at)
        SELECT 'fixture-register-'||n, 'fiction-school-1', 'fiction-student-'||n, 'fixture-arm', 'fixture-term',
          '2026-12-01', 'PRESENT', 'fiction-actor', now() FROM generate_series(1, 1200) n;
      INSERT INTO presence_stations (id, school_id, name, operator_id, direction, enabled)
        VALUES ('fixture-station', 'fiction-school-1', 'Fictional gate', 'fiction-actor', 'BOTH', true);
      INSERT INTO presence_events (id, school_id, actor_id, holder_id, holder_kind, station_id, card_id, action, outcome,
        school_day, captured_at, received_at, policy_version)
        SELECT 'fixture-event-'||n, 'fiction-school-1', 'fiction-actor', 'fiction-student-'||n, 'STUDENT', 'fixture-station',
          'fixture-card-'||n, 'IN', 'RECORDED', '2026-12-01', '2026-12-01 07:30:00', '2026-12-01 07:30:00', 1
        FROM generate_series(1, 1200) n;
      INSERT INTO presence_days (school_id, holder_id, holder_kind, school_day, policy_version, first_in, open_since)
        SELECT school_id, holder_id, holder_kind, school_day, policy_version, captured_at, captured_at FROM presence_events;
    `);
    const snapshot = () => db!.$queryRaw`
      SELECT
        (SELECT count(*) FROM schools) AS schools,
        (SELECT md5(string_agg(to_jsonb(c)::text, ',' ORDER BY id)) FROM id_cards c) AS cards,
        (SELECT md5(string_agg(to_jsonb(a)::text, ',' ORDER BY id)) FROM attendance_records a) AS register,
        (SELECT md5(string_agg(to_jsonb(e)::text, ',' ORDER BY ordinal)) FROM presence_events e) AS events,
        (SELECT md5(string_agg(concat_ws('|', holder_id, first_in, open_since, completed_minutes), ',' ORDER BY holder_id))
          FROM presence_days) AS projections`;
    const before = await snapshot();
    const start = performance.now();
    await db.$executeRawUnsafe(migration(target));
    const migrationMs = Math.round(performance.now() - start);
    expect(await snapshot()).toEqual(before);
    const [state] = await db.$queryRaw<{ rows: bigint; flags: bigint; roleBypasses: boolean; policies: bigint }[]>`
      SELECT (SELECT count(*) FROM presence_days WHERE shift_end IS NULL) AS rows,
        (SELECT count(*) FROM presence_extensions) AS flags,
        (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'app_user') AS "roleBypasses",
        (SELECT count(*) FROM pg_class WHERE relname IN ('presence_devices','presence_offline_items') AND relforcerowsecurity) AS policies`;
    expect(state).toEqual({ rows: 1200n, flags: 0n, roleBypasses: false, policies: 2n });
    console.info(JSON.stringify({ presenceMigration: { replayedMigrations: baseline.length, schools: 24,
      students: 1200, preservedRegisterRows: 1200, preservedGateEvents: 1200, migrationMs } }));
  } finally {
    await db?.$disconnect();
    if (created) await admin.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.$disconnect();
  }
}, 180_000);
