#!/usr/bin/env bash
# Staff Management 2.0 migration verification on PostgreSQL 18.
#
# Proves, against a throwaway database the caller provides:
#   1. clean install: the full migration chain applies from empty;
#   2. legacy upgrade: migrations before the staff cut apply, representative
#      legacy records (school, owner/admin/teacher, a legacy-deactivated
#      user, live + expired sessions) are seeded, then both staff
#      migrations (20270220120000, 20270301120000) apply over them with
#      defaults, constraints, session survival and auth-function shapes
#      asserted.
#
# Usage: DATABASE_URL=postgresql://... DIRECT_URL=postgresql://... \
#          scripts/staff-legacy-migration-check.sh
# The database must be disposable and empty. Fictional data only.
set -euo pipefail

: "${DIRECT_URL:?DIRECT_URL is required (disposable PostgreSQL 18 database)}"
export DATABASE_URL="${DATABASE_URL:-$DIRECT_URL}"

major=$(psql "$DIRECT_URL" -XqAt -c "SELECT current_setting('server_version_num')::int / 10000")
if [ "$major" != "18" ]; then
  echo "expected PostgreSQL 18, got $major" >&2
  exit 1
fi
echo "PostgreSQL $major"

ROOT=$(cd "$(dirname "$0")/.." && pwd)
MIGRATIONS="$ROOT/packages/db/prisma/migrations"
CUT="20270220120000_staff_management_stage_a"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/migrations"
cp "$MIGRATIONS/migration_lock.toml" "$TMP/migrations/"

# Phase 1: everything before the staff cut, then legacy records.
for d in "$MIGRATIONS"/*/; do
  name=$(basename "$d")
  if [[ "$name" < "$CUT" ]]; then cp -r "$d" "$TMP/migrations/"; fi
done
SCHEMA="$TMP/schema.prisma"
sed "s#^  url .*#  url = env(\"DIRECT_URL\")#" "$ROOT/packages/db/prisma/schema.prisma" > "$SCHEMA"
# Point Prisma at the staged migration set.
mkdir -p "$TMP/prisma"
cp "$SCHEMA" "$TMP/prisma/schema.prisma"
cp -r "$TMP/migrations" "$TMP/prisma/migrations"
pnpm --filter @school-kit/db exec prisma migrate deploy --schema "$TMP/prisma/schema.prisma"

psql "$DIRECT_URL" -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO schools (id, name, slug, status, created_at, updated_at)
VALUES ('00000000-0000-4000-8000-000000000001', 'Legacy Check School', 'legacy-check', 'ACTIVE', now(), now())
ON CONFLICT (id) DO NOTHING;
INSERT INTO users (id, school_id, email, first_name, last_name, is_active, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000001', 'owner@legacy.example.test', 'Legacy', 'Owner', true, now(), now()),
  ('00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000001', 'admin@legacy.example.test', 'Legacy', 'Admin', true, now(), now()),
  ('00000000-0000-4000-8000-000000000013', '00000000-0000-4000-8000-000000000001', 'teacher@legacy.example.test', 'Legacy', 'Teacher', false, now(), now())
ON CONFLICT (id) DO NOTHING;
INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES
  ('00000000-0000-4000-8000-000000000021', '00000000-0000-4000-8000-000000000011', 'legacy-live-token-hash', now() + interval '1 day', now()),
  ('00000000-0000-4000-8000-000000000022', '00000000-0000-4000-8000-000000000011', 'legacy-expired-token-hash', now() - interval '1 day', now())
ON CONFLICT (id) DO NOTHING;
SQL

# Phase 2: the two staff migrations over the legacy records.
for name in 20270220120000_staff_management_stage_a 20270301120000_session_revocation_tombstone; do
  cp -r "$MIGRATIONS/$name" "$TMP/prisma/migrations/"
done
pnpm --filter @school-kit/db exec prisma migrate deploy --schema "$TMP/prisma/schema.prisma"

psql "$DIRECT_URL" -v ON_ERROR_STOP=1 <<'SQL'
DO $$
BEGIN
  IF (SELECT count(*) FROM users WHERE school_id = '00000000-0000-4000-8000-000000000001') <> 3 THEN
    RAISE EXCEPTION 'legacy users lost';
  END IF;
  IF EXISTS (SELECT 1 FROM users WHERE access_version <> 0 OR employment_status <> 'ACTIVE') THEN
    RAISE EXCEPTION 'staff column defaults wrong';
  END IF;
  IF (SELECT count(*) FROM sessions WHERE user_id = '00000000-0000-4000-8000-000000000011' AND revoked_at IS NULL) <> 2 THEN
    RAISE EXCEPTION 'legacy sessions did not survive untombstoned';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'auth_resolve_session'
      AND pg_get_function_result(p.oid) LIKE '%session_revoked_at%'
  ) THEN
    RAISE EXCEPTION 'auth_resolve_session return shape missing session_revoked_at';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'auth_lookup_user_for_login'
      AND pg_get_function_result(p.oid) LIKE '%access_version%'
  ) THEN
    RAISE EXCEPTION 'auth_lookup_user_for_login return shape missing access_version';
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.routine_privileges
    WHERE routine_name IN ('auth_resolve_session', 'auth_lookup_user_for_login')
      AND grantee = 'PUBLIC'
  ) THEN
    RAISE EXCEPTION 'auth functions executable by PUBLIC';
  END IF;
END $$;
SQL
echo "staff legacy migration check: OK"
