#!/usr/bin/env bash
# Local integration proof. This creates its own PostgreSQL cluster and accepts
# no database URL from the caller. All mutations target that disposable cluster.
set -euo pipefail
: "${PG18_BIN:?Set PG18_BIN to the PostgreSQL 18 bin directory}"
: "${STAFF_QUAL_BASE:?Set the exact main baseline commit}"
: "${STAFF_QUAL_BACKEND:?Set the exact backend commit}"
psql_bin=${PSQL_BIN:-"$PG18_BIN/psql"}
port=${STAFF_QUAL_PORT:-55433}
root=$(git rev-parse --show-toplevel)
cd "$root"
scratch=$(mktemp -d /tmp/schoolkit-staff-release.XXXXXXXX)
recovery_pids=()
cleanup() {
  for pid in "${recovery_pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  "$PG18_BIN/pg_ctl" -D "$scratch/data" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

unset DATABASE_URL DIRECT_URL PGHOST PGPORT PGDATABASE PGUSER PGSERVICE PGSERVICEFILE
export PGPASSWORD
PGPASSWORD=$(openssl rand -hex 24)
printf '%s\n' "$PGPASSWORD" > "$scratch/password"
chmod 600 "$scratch/password"
"$PG18_BIN/initdb" -D "$scratch/data" -U school_kit --pwfile="$scratch/password" --auth-host=scram-sha-256 --auth-local=trust > "$scratch/init.log"
# Verify the socket belongs to this fresh cluster before running any SQL.
"$PG18_BIN/pg_ctl" -D "$scratch/data" -l "$scratch/postgres.log" -o "-h 127.0.0.1 -p $port -k $scratch -c io_method=worker" -w start
actual=$("$psql_bin" -h "$scratch" -p "$port" -U school_kit -d postgres -XAtc "SHOW data_directory")
test "$actual" = "$scratch/data"
major=$("$psql_bin" -h "$scratch" -p "$port" -U school_kit -d postgres -XAtc "SELECT current_setting('server_version_num')::int / 10000")
test "$major" = 18
printf 'Verified disposable PostgreSQL %s at local port %s\n' "$major" "$port"

sql() {
  "$psql_bin" -h "$scratch" -p "$port" -U school_kit -d "$database" -X -v ON_ERROR_STOP=1 "$@"
}
prepare() {
  database=$1
  "$PG18_BIN/createdb" -h "$scratch" -p "$port" -U school_kit "$database"
  sql -f infra/postgres/init/01-extensions.sql
  sed "s/ON DATABASE school_kit/ON DATABASE $database/" infra/postgres/init/02-app-role.sql | sql
  export DIRECT_URL="postgresql://school_kit:$PGPASSWORD@127.0.0.1:$port/$database"
  export DATABASE_URL="postgresql://app_user:app_user@127.0.0.1:$port/$database"
}
stage_tree() {
  local ref=$1 destination=$2
  mkdir -p "$destination"
  git archive "$ref" packages/db/prisma/migrations packages/db/prisma/schema.prisma | tar -x -C "$destination"
}
migrate() {
  local prisma_dir="$1/packages/db/prisma"
  cat > "$scratch/prisma.config.mjs" <<CONFIG
export default {
  schema: "$prisma_dir/schema.prisma",
  migrations: { path: "$prisma_dir/migrations" },
  datasource: { url: process.env.DIRECT_URL }
};
CONFIG
  corepack pnpm --filter @school-kit/db exec prisma migrate deploy --config "$scratch/prisma.config.mjs" > "$scratch/migrate.log" 2>&1 || {
    tail -45 "$scratch/migrate.log"
    return 1
  }
  tail -4 "$scratch/migrate.log"
  local expected applied
  expected=$(find "$prisma_dir/migrations" -mindepth 1 -maxdepth 1 -type d | wc -l)
  applied=$(sql -qAtc 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
  test "$applied" -eq "$expected"
  for file in "$prisma_dir"/migrations/*/migration.sql; do
    name=$(basename "$(dirname "$file")")
    read -r checksum _ < <(sha256sum "$file")
    printf '%s|%s\n' "$name" "$checksum"
  done | LC_ALL=C sort > "$scratch/expected-ledger"
  sql -qAtc 'SELECT migration_name, checksum FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL' |
    LC_ALL=C sort > "$scratch/actual-ledger"
  diff -u "$scratch/expected-ledger" "$scratch/actual-ledger"
  printf 'Migration ledger contains %d applied entries\n' "$applied"
}
check_upgrade() {
  local label=$1 destination=$2
  prepare "$label"
  migrate "$scratch/main"
  sql -f scripts/staff-release/fixtures.sql
  sql -qAt -f scripts/staff-release/preservation.sql > "$scratch/before"
  if [[ "$label" == staff_qual_combined && "${STAFF_QUAL_RECOVERY:-0}" == 1 ]]; then
    source scripts/staff-release/recovery.sh
    recovery_before_migrate
  fi
  migrate "$destination"
  sql -qAt -f scripts/staff-release/preservation.sql > "$scratch/after"
  diff -u "$scratch/before" "$scratch/after"
  sql -f scripts/staff-release/catalog.sql
  sql -qAtc "SELECT count(*) FROM users WHERE id LIKE '%-legacy' AND NOT is_active AND employment_status = 'ACTIVE' AND suspended_at IS NULL AND suspension_reason IS NULL" | grep -qx 2
  local result
  result=$("$psql_bin" "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
SET LOCAL app.current_school_id = '7cfe7e42-9497-460d-8c14-e469b1590001';
SELECT count(*) FROM users;
SELECT count(*) FROM users WHERE school_id = '7cfe7e42-9497-460d-8c14-e469b1590002';
SELECT count(*) FROM auth_resolve_session(encode(digest('7cfe7e42-9497-460d-8c14-e469b1590001-valid-token','sha256'),'hex')) WHERE user_is_active AND expires_at > now();
SELECT count(*) FROM auth_resolve_session(encode(digest('7cfe7e42-9497-460d-8c14-e469b1590001-expired-token','sha256'),'hex')) WHERE expires_at <= now();
SELECT count(*) FROM pg_roles WHERE rolname = current_user AND NOT rolsuper AND NOT rolbypassrls;
ROLLBACK;
SQL
)
  test "$result" = $'5\n0\n1\n1\n1'
  sql -qAtc "SELECT count(*) FROM pg_class WHERE relname IN ('users','teacher_assignments','report_cards','sessions') AND relrowsecurity AND relforcerowsecurity" | grep -qx 4
  sql -qAtc "SELECT count(*) FROM information_schema.routine_privileges WHERE routine_name IN ('auth_resolve_session','auth_lookup_user_for_login') AND grantee = 'PUBLIC'" | grep -qx 0
  printf '%s preserved the fixture and passed restricted-role and resolver checks\n' "$label"
  if [[ "$label" == staff_qual_combined && "${STAFF_QUAL_RECOVERY:-0}" == 1 ]]; then
    recovery_after_migrate
  fi
}
stage_tree "$STAFF_QUAL_BASE" "$scratch/main"
stage_tree "$STAFF_QUAL_BACKEND" "$scratch/backend"
stage_tree HEAD "$scratch/combined"
prepare staff_qual_clean
migrate "$scratch/combined"
sql -f scripts/staff-release/catalog.sql
check_upgrade staff_qual_combined "$scratch/combined"
check_upgrade staff_qual_isolated "$scratch/backend"
