# Sourced only by qualify.sh after creation of its private database.
# Both servers and Redis are temporary and run against the harness's data.
: "${STAFF_QUAL_OLD_API_DIR:?Set the baseline API build directory}"
: "${STAFF_QUAL_REDIS_SERVER:?Set the Redis server executable}"
: "${STAFF_QUAL_REDIS_CLI:?Set the Redis CLI executable}"

recovery_start_redis() {
  redis_port=${STAFF_QUAL_REDIS_PORT:-36383}
  export REDIS_URL="redis://127.0.0.1:$redis_port"
  "$STAFF_QUAL_REDIS_SERVER" --bind 127.0.0.1 --port "$redis_port" --save "" --appendonly no --unixsocket "$scratch/redis.sock" --unixsocketperm 700 --dir "$scratch" > "$scratch/redis.log" 2>&1 &
  redis_pid=$!
  recovery_pids+=("$redis_pid")
  for attempt in $(seq 1 30); do
    if recovery_redis PING >/dev/null 2>&1; then return; fi
    if ! kill -0 "$redis_pid" 2>/dev/null; then tail -15 "$scratch/redis.log"; return 1; fi
    sleep 1
  done
  return 1
}

recovery_redis() { "$STAFF_QUAL_REDIS_CLI" -s "$scratch/redis.sock" --raw "$@"; }

recovery_start_api() {
  local api_dir=$1 port=$2 log=$3
  (
    cd "$api_dir"
    export API_PORT="$port" NODE_ENV=development
    exec node dist/main.js
  ) > "$log" 2>&1 &
  api_pid=$!
  recovery_pids+=("$api_pid")
}

recovery_ready() {
  local port=$1 log=$2
  for attempt in $(seq 1 45); do
    curl -fs -o /dev/null "http://localhost:$port/api/v1/health" && return
    if ! kill -0 "$api_pid" 2>/dev/null; then tail -25 "$log"; return 1; fi
    sleep 1
  done
  tail -25 "$log"
  return 1
}

recovery_check() {
  local port=$1 token=$2 status=$3 expected=${4:-} actual
  actual=$(curl -sS -o "$scratch/auth-response.json" -w '%{http_code}' \
    -H "Authorization: Bearer $token" "http://localhost:$port/api/v1/auth/sessions")
  if [[ "$actual" != "$status" ]]; then
    printf 'Expected HTTP %s, got %s at port %s\n' "$status" "$actual" "$port" >&2
    cat "$scratch/auth-response.json" >&2
    for log in "$scratch"/old*.log "$scratch"/new.log; do [[ ! -f "$log" ]] || tail -12 "$log" >&2; done
    return 1
  fi
  if [[ -n "$expected" ]]; then
    printf "HTTP %s checked at port %s, expected %s\n" "$actual" "$port" "$expected"
    node -e 'const body = require(process.argv[1]); if (body.error?.code !== process.argv[2]) process.exit(1)' \
      "$scratch/auth-response.json" "$expected"
  fi
}

recovery_stop() {
  kill -TERM "$1" 2>/dev/null || true
  wait "$1" 2>/dev/null || true
}

recovery_before_migrate() {
  old_port=${STAFF_QUAL_OLD_API_PORT:-4114}
  new_port=${STAFF_QUAL_NEW_API_PORT:-4115}
  token=7cfe7e42-9497-460d-8c14-e469b1590001-valid-token
  token_hash=$(printf '%s' "$token" | sha256sum | cut -f1 -d' ')
  export BETTER_AUTH_SECRET RESULT_PIN_HMAC_KEY
  BETTER_AUTH_SECRET=$(openssl rand -hex 32)
  RESULT_PIN_HMAC_KEY=$(openssl rand -hex 32)
  recovery_start_redis
  recovery_start_api "$STAFF_QUAL_OLD_API_DIR" "$old_port" "$scratch/old.log"
  recovery_ready "$old_port" "$scratch/old.log"
  recovery_check "$old_port" "$token" 200
  recovery_check "$old_port" 7cfe7e42-9497-460d-8c14-e469b1590001-expired-token 401 SESSION_EXPIRED
  test "$(recovery_redis EXISTS "session:$token_hash")" = 1
  recovery_stop "$api_pid"
  printf 'Baseline API authenticated an existing credential and rejected the expired one\n'
}

recovery_after_migrate() {
  # Force a real startup failure after migration by occupying only this
  # harness's selected port. No production listener is stopped or replaced.
  node -e 'require("node:http").createServer().listen(Number(process.argv[1]))' "$new_port" &
  local blocker=$! failed_pid
  recovery_pids+=("$blocker")
  for attempt in $(seq 1 30); do
    node -e 'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1"); s.on("connect", () => s.end()); s.on("error", () => process.exit(1))' "$new_port" && break
    sleep 1
  done
  recovery_start_api "$root/apps/api" "$new_port" "$scratch/startup-fail.log"
  failed_pid=$api_pid
  if wait "$failed_pid"; then return 1; fi
  grep -q EADDRINUSE "$scratch/startup-fail.log" || { tail -30 "$scratch/startup-fail.log"; return 1; }
  recovery_stop "$blocker"
  recovery_start_api "$root/apps/api" "$new_port" "$scratch/new.log"
  recovery_ready "$new_port" "$scratch/new.log"
  local new_pid=$api_pid
  recovery_check "$new_port" 7cfe7e42-9497-460d-8c14-e469b1590002-valid-token 200
  printf 'Startup failed after migration, then forward recovery authenticated existing credentials\n'

  recovery_start_api "$STAFF_QUAL_OLD_API_DIR" "$old_port" "$scratch/old-mixed.log"
  recovery_ready "$old_port" "$scratch/old-mixed.log"
  local old_pid=$api_pid
  # Refresh the legacy entry so setup time does not consume its 30-second TTL.
  recovery_redis DEL "session:$token_hash" >/dev/null
  recovery_check "$old_port" "$token" 200
  test "$(recovery_redis TTL "session:$token_hash")" -ge 25
  sql -qc "UPDATE users SET is_active = false WHERE id = '7cfe7e42-9497-460d-8c14-e469b1590001-owner'; UPDATE sessions SET revoked_at = now() WHERE id = '7cfe7e42-9497-460d-8c14-e469b1590001-session';"
  test "$(recovery_redis ACL SETUSER default -set -del)" = OK
  local invalidation_failure
  invalidation_failure=$(recovery_redis DEL "session:$token_hash" 2>&1 || true)
  [[ "$invalidation_failure" == *NOPERM* ]]
  recovery_check "$new_port" "$token" 401 USER_INACTIVE
  sql -qc "UPDATE users SET is_active = true WHERE id = '7cfe7e42-9497-460d-8c14-e469b1590001-owner'"
  recovery_check "$old_port" "$token" 200
  recovery_check "$new_port" "$token" 401 INVALID_SESSION
  test "$(recovery_redis ACL SETUSER default +set +del)" = OK
  recovery_redis DEL "session:$token_hash" >/dev/null
  recovery_check "$old_port" "$token" 401 SESSION_EXPIRED
  printf 'Mixed versions reproduced stale old-cache access. New code and the cold legacy resolver both rejected the tombstone\n'

  # Emergency compatibility rehearsal. Fence both simulated application
  # instances before invalidating sessions and their private cache.
  recovery_stop "$old_pid"
  recovery_stop "$new_pid"
  sql -qc 'DELETE FROM sessions'
  recovery_redis FLUSHDB >/dev/null
  recovery_start_api "$STAFF_QUAL_OLD_API_DIR" "$old_port" "$scratch/old-recovery.log"
  recovery_ready "$old_port" "$scratch/old-recovery.log"
  recovery_check "$old_port" "$token" 401 INVALID_SESSION
  recovery_check "$old_port" 7cfe7e42-9497-460d-8c14-e469b1590002-valid-token 401 INVALID_SESSION
  sql -qc "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ('qualification-fresh-session', '7cfe7e42-9497-460d-8c14-e469b1590002-owner', encode(digest('release-qa-fresh-token','sha256'),'hex'), now()+interval '1 hour')"
  recovery_check "$old_port" release-qa-fresh-token 200
  recovery_stop "$api_pid"
  recovery_stop "$redis_pid"
  printf 'Fenced emergency rollback invalidated existing sessions and passed old-version authentication smoke checks\n'
}
