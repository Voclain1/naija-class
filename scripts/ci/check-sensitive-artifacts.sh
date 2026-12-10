#!/usr/bin/env bash
# Fails when a database dump, key file or local secret file is tracked.
# Looks at tracked files by name AND by content signature, so renaming
# dump.rdb to something else does not get past it. Never prints file contents.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
bad=0
name_re='(\.rdb|\.dump|\.sqlite3?|\.sql\.gz|\.sql\.zst|\.bak|\.pem|\.p12|\.pfx|\.keystore|\.jks|id_rsa|id_ed25519)$|(^|/)\.env(\.[A-Za-z0-9_-]+)?$'
allow_re='(^|/)\.env\.example$|^infra/vps/releases/.*/manifest\.env$'
while IFS= read -r f; do
  [ -f "$f" ] || continue
  if [[ "$f" =~ $name_re ]] && ! [[ "$f" =~ $allow_re ]]; then
    echo "::error file=$f::tracked sensitive artifact by name (dump, key or env file). Remove it and add an ignore rule."; bad=1; continue
  fi
  # content signatures: Redis RDB, SQLite, PostgreSQL custom dump, PEM private key
  head=$(head -c 16 "$f" | LC_ALL=C tr -d '\000' || true)
  case "$head" in
    REDIS0*|"SQLite format 3"*|PGDMP*) echo "::error file=$f::tracked binary database dump (by content)."; bad=1;;
  esac
  if [ "$(wc -c <"$f")" -lt 200000 ] && grep -qE -- '-----BEGIN ([A-Z]+ )?PRIVATE KEY-----' "$f" 2>/dev/null; then
    echo "::error file=$f::tracked private key."; bad=1
  fi
done < <(git ls-files)
[ "$bad" = 0 ] && echo "no sensitive artifacts tracked"
exit "$bad"
