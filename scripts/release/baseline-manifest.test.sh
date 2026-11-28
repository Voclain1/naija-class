#!/usr/bin/env bash
# Tests baseline-manifest.sh with a synthetic probe built from this repository's own migrations: a consistent probe yields a
# manifest that validates and matches the server; every kind of disagreement is refused and writes nothing.
set -u
here=$(cd "$(dirname "$0")" && pwd); root=$(cd "$here/../.." && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; fail=0
chk() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, want $3)"; fail=1; fi; }
sha=$(git -C "$root" rev-parse HEAD)
d() { printf '%064d' "$1" | tr 0 "$2"; }
mkdir -p "$T/tree"; git -C "$root" archive "$sha" packages/db/prisma/migrations | tar -x -C "$T/tree"
python3 - "$T/tree/packages/db/prisma/migrations" "$root/infra/vps/release" > "$T/rows" <<'PY'
import sys; sys.path.insert(0, sys.argv[2]); import release_tool as t
for m in t.scan_migrations(sys.argv[1]): print(f"PROBE migration {m['name']} {m['checksum']} t f")
PY
mkprobe() { # -> probe on stdout
  for s in api render-worker web portal; do echo "PROBE image $s ghcr.io/voclain1/school-kit-$s@sha256:$(d 1 a)"; echo "PROBE label $s $sha"; done
  echo "PROBE migrate-image ghcr.io/voclain1/school-kit-migrate@sha256:$(d 1 b) $sha"; echo "PROBE pg_major 18"; cat "$T/rows"
}
run() { bash "$here/baseline-manifest.sh" "$1" "$T/out.json" "${@:2}" >"$T/log" 2>&1; echo $?; }
mkprobe > "$T/p.ok"; rm -f "$T/out.json"
chk "a consistent probe builds a baseline" "$(run "$T/p.ok")" 0
chk "  ...the manifest validates" "$(python3 "$root/infra/vps/release/release_tool.py" validate "$T/out.json")" ok
chk "  ...it is for the API's commit" "$(python3 "$root/infra/vps/release/release_tool.py" jget "$T/out.json" git_sha)" "$sha"
refuse() { rm -f "$T/out.json"; chk "$1" "$(run "$2" "${@:3}"):$([ -e "$T/out.json" ] && echo written || echo nothing)" "3:nothing"; }
sed '0,/^PROBE migration /{/^PROBE migration /d}' "$T/p.ok" > "$T/p1"; refuse "a migration the commit has but the server lacks is refused" "$T/p1"
{ cat "$T/p.ok"; echo "PROBE migration 29990101000000_not_in_the_commit $(d 1 c) t f"; } > "$T/p2"; refuse "a migration the server has but the commit lacks is refused" "$T/p2"
awk '/^PROBE migration /&&!d{$4=sprintf("%064d",0);d=1}1' "$T/p.ok" > "$T/p3"; refuse "a different checksum is refused" "$T/p3"
awk '/^PROBE migration /&&!d{$5="f";d=1}1' "$T/p.ok" > "$T/p4"; refuse "an unfinished migration is refused" "$T/p4"
awk '/^PROBE migration /&&!d{$6="t";d=1}1' "$T/p.ok" > "$T/p5"; refuse "a rolled-back migration is refused" "$T/p5"
grep -v '^PROBE image web ' "$T/p.ok" > "$T/p6"; refuse "a missing image digest is refused" "$T/p6"
sed 's#PROBE image api ghcr.io/voclain1/school-kit-api@#PROBE image api example.com/other/school-kit-api@#' "$T/p.ok" > "$T/p7"; refuse "an image from another registry is refused" "$T/p7"
sed 's/^\(PROBE label portal \).*/\1deadbeef/' "$T/p.ok" > "$T/p8"; refuse "a malformed revision label is refused" "$T/p8"
sed "s/^\(PROBE label web \).*/\1$(d 1 e | cut -c1-40)/" "$T/p.ok" > "$T/p9"; refuse "a commit this repository does not have is refused" "$T/p9"
sed "s/^\(PROBE migrate-image .* \).*/\1$(d 1 e | cut -c1-40)/" "$T/p.ok" > "$T/p10"; refuse "no migration runner for the API's commit is refused" "$T/p10"
refuse "...and an override that is not a registry digest is refused" "$T/p10" --migrate-image "ghcr.io/voclain1/school-kit-migrate:latest"
rm -f "$T/out.json"; chk "...an override that is one is accepted" "$(run "$T/p10" --migrate-image "ghcr.io/voclain1/school-kit-migrate@sha256:$(d 1 f)")" 0
: > "$T/p11"; refuse "an empty probe is refused" "$T/p11"
exit $fail
