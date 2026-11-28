#!/usr/bin/env bash
# Builds the BASELINE manifest of what production runs now, from the read-only probe block (the "PROBE" lines at the end of
# the Termius assessment, docs/reviews/release-activation-assessment-2026-11-28.md). It never touches production: it reads the
# pasted probe text and this repository, and writes one JSON file.
#
#   baseline-manifest.sh <probe.txt> <out-manifest.json> [--migrate-image ghcr.io/...@sha256:...]
#
# It REFUSES (exit 3, nothing written) unless all of these hold, so an adopted baseline is exactly what runs:
#   * api, render-worker, web and portal each have a registry digest (`repo@sha256:`), and a revision label naming a commit
#     this repository knows;
#   * the migration runner image is known (on the server by label, or given with --migrate-image) and its revision is the
#     API's commit, so the migrations directory used is the one the running code expects;
#   * the manifest built from that commit's migrations agrees with the server's `_prisma_migrations` rows: the same names, the
#     same Prisma checksums, every one finished, none rolled back, none unfinished, none missing, none extra.
# Probe lines:  PROBE image <svc> <ref>  ·  PROBE label <svc> <commit>  ·  PROBE migrate-image <ref> <commit>
#               PROBE pg_major <n>   ·  PROBE migration <name> <checksum> <t|f finished> <t|f rolled back>
set -euo pipefail
exec </dev/null
probe=${1:?probe file}; out=${2:?output file}; shift 2
migrate_override=""
while [ $# -gt 0 ]; do case $1 in --migrate-image) migrate_override=${2:?}; shift 2 ;; *) echo "unknown option $1" >&2; exit 64 ;; esac; done
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd); root=$(cd "$here/../.." && pwd); tool="$root/infra/vps/release/release_tool.py"
refuse() { echo "REFUSED: $*" >&2; exit 3; }
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
grep -E '^PROBE ' "$probe" | sed 's/\r$//' > "$t/probe" || refuse "the probe file holds no PROBE lines"
get() { awk -v k="$1" -v s="$2" '$2 == k && $3 == s { print $4 }' "$t/probe" | head -n 1; }
declare -A ref commit
for s in api render-worker web portal; do
  ref[$s]=$(get image "$s"); commit[$s]=$(get label "$s")
  [[ ${ref[$s]} =~ ^ghcr\.io/voclain1/school-kit-$s@sha256:[0-9a-f]{64}$ ]] || refuse "no registry digest for $s in the probe (got '${ref[$s]:-nothing}')"
  [[ ${commit[$s]} =~ ^[0-9a-f]{40}$ ]] || refuse "no revision label for $s in the probe (got '${commit[$s]:-nothing}')"
  git -C "$root" cat-file -e "${commit[$s]}^{commit}" 2>/dev/null || refuse "$s runs commit ${commit[$s]}, which this repository does not have (fetch it)"
done
if [ -n "$(get image cbt)" ] && [ "$(get image cbt)" != NONE ]; then ref[cbt]=$(get image cbt); fi
sha=${commit[api]}
if [ -n "$migrate_override" ]; then migrate=$migrate_override
else
  mapfile -t cands < <(awk -v c="$sha" '$2 == "migrate-image" && $4 == c { print $3 }' "$t/probe")
  [ "${#cands[@]}" -eq 1 ] || refuse "expected exactly one migration runner image labelled with the API's commit $sha on the server, found ${#cands[@]}; give the right one with --migrate-image"
  migrate=${cands[0]}
fi
[[ $migrate =~ ^ghcr\.io/voclain1/school-kit-migrate@sha256:[0-9a-f]{64}$ ]] || refuse "the migration runner image is not a registry digest: $migrate"
pg=$(awk '$2 == "pg_major" { print $3 }' "$t/probe" | head -n 1); [[ $pg =~ ^[0-9]+$ ]] || refuse "no PostgreSQL major in the probe"
# the migrations the running code expects: that commit's directory, nothing else
mkdir -p "$t/tree"; git -C "$root" archive "$sha" packages/db/prisma/migrations | tar -x -C "$t/tree"
args=(--git-sha "$sha" --pg-major "$pg" --migrations-dir "$t/tree/packages/db/prisma/migrations" --migrate-image "$migrate" --out "$t/manifest.json" --note "baseline of what production runs; built from a read-only probe")
for s in api render-worker web portal cbt; do [ -z "${ref[$s]:-}" ] || args+=(--image "$s=${ref[$s]}"); done
python3 "$tool" build-manifest "${args[@]}" >/dev/null || refuse "the manifest could not be built from commit $sha"
# per-unit provenance is each image's own commit label, not the API's
python3 - "$t/manifest.json" "$t/probe" <<'PY'
import json, sys
m = json.load(open(sys.argv[1])); labels = {}
for line in open(sys.argv[2]):
    p = line.split()
    if len(p) >= 4 and p[:2] == ["PROBE", "label"]:
        labels[p[2]] = p[3]
for u in list(m.get("provenance", {})):
    if u in labels:
        m["provenance"][u] = labels[u]
json.dump(m, open(sys.argv[1], "w"), indent=2, sort_keys=True)
PY
# the server's rows must be exactly the manifest's migrations
awk '$2 == "migration" { printf "%s\t%s\t%s\t%s\n", $3, $4, $5, $6 }' "$t/probe" > "$t/applied"
[ -s "$t/applied" ] || refuse "the probe holds no _prisma_migrations rows"
python3 "$tool" validate "$t/manifest.json" >/dev/null || refuse "the manifest does not validate"
plan=$(python3 "$tool" plan --manifest "$t/manifest.json" --applied "$t/applied") || refuse "the plan could not be computed"
python3 - "$plan" "$t/manifest.json" "$t/applied" <<'PY' || refuse "the server's migrations do not match the migrations of the API's commit (see above)"
import json, sys
plan, m = json.loads(sys.argv[1]), json.load(open(sys.argv[2]))
applied = [l.rstrip("\n").split("\t") for l in open(sys.argv[3]) if l.strip()]
bad = []
if plan["pending"]:
    bad.append(f"{len(plan['pending'])} migration(s) in the commit are not applied on the server: {[p['name'] if isinstance(p, dict) else p for p in plan['pending']][:5]}")
blockers = [b for b in plan["blockers"] if b != "NO_BASELINE"]   # there is, by definition, no recorded baseline yet
if blockers:
    bad.append(f"blockers: {blockers}")
want = {x["name"]: x["checksum"] for x in m["migrations"]}
have = {a[0]: a for a in applied}
extra = sorted(set(have) - set(want))
if extra:
    bad.append(f"the server has {len(extra)} migration(s) the commit does not: {extra[:5]}")
for n, c in want.items():
    row = have.get(n)
    if row is None: continue
    if row[1] != c: bad.append(f"{n}: server checksum differs from the commit's")
    if row[2] != "t" or row[3] != "f": bad.append(f"{n}: not finished, or rolled back, on the server")
if bad:
    print("\n".join("  - " + b for b in bad), file=sys.stderr); sys.exit(1)
PY
install -m 0644 "$t/manifest.json" "$out"
echo "baseline manifest: $out"
echo "release_id: $(python3 "$tool" jget "$out" release_id)"
echo "sha256:     $(sha256sum "$out" | cut -d' ' -f1)"
echo "commit:     $sha   migrations: $(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))["migrations"]))' "$out"), head $(python3 "$tool" jget "$out" schema_head)"
