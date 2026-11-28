# Release pipeline: production activation assessment (read-only)

Date: 2026-11-28. Companion to `docs/runbooks/automated-release.md` §9 (the activation checklist) and
`docs/reviews/deployment-ci-qualification-2026-11-27.md`.

## 0. What this is, and what it is not

**Nothing on production was read, changed, rebuilt or redeployed to write this.** The production applications keep running
the images they run today; this pull request builds no application image and deploys nothing. Everything below is derived
from the repository (`infra/vps/`), the CI results, and the isolated qualification, which uses a twin of production's shape
with stand-in application images. Where a fact can only come from the server, it is listed in §3 as a **read-only check
for the owner to run**, with the command. No step here starts a release, creates a manifest, changes a file or restarts a
container, and `AUTO_ENABLED` does not exist and is not created.

## 1. What is established, and by what

| Claim | Evidence | Confidence |
|---|---|---|
| The orchestration (phases, resume, rollback from local images, fix-forward, approvals, maintenance, acceptance) behaves as designed under failure | 37 qualification scenarios on real PostgreSQL 18, Redis, Caddy 2.10 and Docker, run locally on the final code and by the hosted workflow | High for the orchestration |
| The 2026-11-27 stdin incident cannot recur | s24 reproduces it with real containers and shows the fix; a static guard fails CI on a heredoc- or pipe-fed script | High |
| Money integrity is never weakened | acceptance compares the money and webhook counters to a baseline taken before the release; duplicate Paystack references and over-allocation have zero tolerance (s20, s29) | High |
| Caddy changes are recoverable and never overwrite someone else's edit | s26, s28, s30, s36; 40 unit tests | High |
| Unrelated sites (BetGenius, custom school domains) are untouched | byte-for-byte checks in s03, s20, s26, s28 | High for static sites; see §2 R2 for proxied ones |
| Every route is accounted for before a window | s34, s35; unit tests including the exact files `deploy.sh` and `deploy-landing.sh` write | High, once §3 C4 confirms what production holds |
| Real application images start, migrate and shut down inside the tool's time limits | **not shown**: the stand-ins prove the orchestration, not the application | Unknown until the first real release |
| The GitHub workflows run end to end with the production secrets | **not shown**: their logic is in tested scripts; the YAML is linted and parsed | Unknown until the first dispatch |

## 2. Risks that remain

| # | Risk | Why it matters | Mitigation already in place | Owner action |
|---|---|---|---|---|
| R1 | The first real release is the first time real images meet the tool | graceful-stop time, migrations at boot, queue behaviour | the first release is application-only, hand-dispatched, watched; rollback rehearsed before any schema release | follow §9 steps 8, 9, 11 in order |
| R2 | A production route the repository does not show (a hand-written site file, a custom school domain that proxies to a School Kit service) | route accounting rejects any route to a writer, any dynamic or unknown upstream, and any undecided route to a front end, so a release that needs maintenance **will refuse to start** until each is decided | refusal happens at preflight, before anything changes | read §3 C4 and write the decisions file |
| R3 | The mount check compares `st_dev` and `st_ino` inside and outside the container | true for a native Linux bind mount (qualified here); a filesystem that reports different device numbers inside the container would block every window | fails closed: it blocks, it never writes through an unverifiable mount | run §3 C3 once, read-only |
| R4 | Caddy image differences (`find`, `stat`, `sha256sum` inside the container) | the mount check runs them with `docker exec` | qualified on `caddy:2.10`; fails closed | §3 C3 prints their output |
| R5 | Adopt now runs the full acceptance, so adoption itself fails on any pre-existing anomaly in the zero-tolerance counters, a stale off-site backup, a runtime gate that is not off, or an unhealthy service | that is intended, but it means adopt is a real gate | the failure leaves nothing recorded and says which check | §3 C5 and C6 show what it will see |
| R6 | The pinned scheduler, `backup.env` and the original `ops` container must be in the state the tool expects | otherwise preflight refuses | `release.sh adopt` reports it before anything else | §3 C2 |
| R7 | Automatic deployment | would remove the human from a financial system | not enabled: `deployments/AUTO_ENABLED` does not exist and the `workflow_run` trigger is commented out; a schema release needs an approval bound to its manifest's hash either way | leave it off until several watched releases have gone well |
| R8 | The coordinated cutover tool and this one must never overlap | both change maintenance state | this tool refuses while `release/state` is not `NONE`/`REOPENED` and holds one lock | §3 C1 |

## 3. One read-only block for the owner (Termius, on the server)

Paste it as ONE block. It is a single `{ ... }` group, so the shell reads all of it before running anything, and every
`docker` call has its standard input closed: the pasted text cannot be swallowed (the 2026-11-27 incident). It writes
nothing (no file, no `tee`), changes no container, prints no secret (it never prints `deploy.env`, `docker compose config`
bodies or container environments; only the four gate names' values) and uses the overlays production really uses, in the order
`ops-tools/lib.sh` `dco` uses: `docker-compose.yml`, `invoice-565.override.yml`,
`releases/25e54017aa0d41870ab3988f1c55be3d00cab54e/candidate.yml`, `backup-ops.override.yml`, then `release.override.yml`
if present. It reports which of them exist. It does not need the release tooling installed.

```bash
{
cd /opt/school-kit || exit 1
echo "== School Kit release-readiness assessment, READ-ONLY, $(date -u +%FT%TZ)"
F=(-f docker-compose.yml)
for f in invoice-565.override.yml releases/25e54017aa0d41870ab3988f1c55be3d00cab54e/candidate.yml backup-ops.override.yml release.override.yml; do
  if [ -r "$f" ]; then F+=(-f "$f"); echo "overlay present: $f"; else echo "overlay ABSENT:  $f"; fi
done
dco() { docker compose --env-file deploy.env "${F[@]}" "$@" </dev/null; }
dx() { docker exec "$@" </dev/null; }

echo; echo "== C1 cutover tool idle? (nothing, NONE or REOPENED is idle)"
head -n 3 release/state 2>&1 </dev/null
echo "deployments dir: $(ls -d deployments 2>/dev/null || echo none)   AUTO_ENABLED: $(ls deployments/AUTO_ENABLED 2>/dev/null || echo absent)"

echo; echo "== C2 compose with the production overlays: valid? services, images, state"
dco config --quiet 2>&1 | head -n 5; echo "config rc=${PIPESTATUS[0]}"
dco config --services 2>&1 | sort | tr '\n' ' '; echo
dco ps -a --format '{{.Service}} {{.State}} {{.Status}}' 2>&1 | sort
echo "-- running image per service (reference, image id, restarts)"
for c in $(dco ps -q 2>/dev/null); do docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.Image}} restarts={{.RestartCount}}' "$c" </dev/null; done | sort
echo "-- every image the overlays name: present locally? (rollback needs them)"
dco config --images 2>/dev/null | sort -u | while read -r i; do if docker image inspect "$i" >/dev/null 2>&1 </dev/null; then echo "local:   $i"; else echo "MISSING: $i"; fi; done
echo "-- scheduler: cron processes in ops-pinned (must be 1); original ops state; backup.env present?"
sc=$(dco ps -q ops-pinned 2>/dev/null)
if [ -n "$sc" ]; then docker top "$sc" -eo pid,args </dev/null | awk 'NR>1{c=$2; sub(/.*\//,"",c); print c}' | sort | uniq -c; else echo "ops-pinned NOT running"; fi
dco ps -a --format '{{.Service}} {{.State}}' 2>&1 | grep -E '^ops ' || echo "ops (original): not present"
ls -l backup.env backup-ops.override.yml 2>&1 | cut -c1-120

echo; echo "== C3 Caddy: mounts, device:inode, content on both sides"
cc=$(dco ps -q caddy 2>/dev/null); echo "caddy container: ${cc:-NOT RUNNING}"
if [ -n "$cc" ]; then
  docker inspect -f '{{range .Mounts}}{{.Type}} {{.Source}} -> {{.Destination}} rw={{.RW}}{{"\n"}}{{end}}' "$cc" </dev/null
  echo "host:      $(stat -c '%d %i' Caddyfile)  $(sha256sum Caddyfile | cut -c1-16)"
  echo "container: $(dx "$cc" stat -c '%d %i' /etc/caddy/Caddyfile)  $(dx "$cc" sha256sum /etc/caddy/Caddyfile | cut -c1-16)"
fi
echo "-- site files, host then container (names and sha256 prefixes must match)"
( cd sites 2>/dev/null && sha256sum ./*.caddy 2>/dev/null | awk '{print substr($1,1,16), $2}' | sort -k2 )
if [ -n "$cc" ]; then dx "$cc" sh -c 'cd /etc/caddy/sites 2>/dev/null && sha256sum ./*.caddy' 2>/dev/null | awk '{print substr($1,1,16), $2}' | sort -k2; fi

echo; echo "== C4 edge: host blocks, site files, every route and where it goes"
for h in API WEB PORTAL; do printf '%s blocks: ' "$h"; grep -Fxc "{\$${h}_HOST} {" Caddyfile; done
ls -l sites/ 2>&1 | cut -c1-120
grep -n -E '^[^[:space:]#(}].*\{$|reverse_proxy|import upstream|dynamic|respond|redir' Caddyfile sites/*.caddy 2>/dev/null | cut -c1-160
if [ -n "$cc" ]; then
  dx "$cc" caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | python3 -c '
import json, re, sys
c = json.load(sys.stdin)
for srv in c["apps"]["http"]["servers"].values():
    for r in srv.get("routes", []):
        hosts = [h for m in r.get("match", []) for h in m.get("host", [])]
        dyn = "dynamic_upstreams" in json.dumps(r)
        print(hosts or "(any host)", sorted(set(re.findall(r"\"dial\": \"([^\"]+)\"", json.dumps(r)))), "DYNAMIC" if dyn else "")'
fi
echo "-- what answers to which name (container, compose service, project, aliases, addresses, published ports)"
docker ps -aq </dev/null | while read -r id; do docker inspect -f '{{.Name}} svc={{index .Config.Labels "com.docker.compose.service"}} proj={{index .Config.Labels "com.docker.compose.project"}}{{range $k,$v := .NetworkSettings.Networks}} {{$k}}:{{$v.Aliases}} {{$v.IPAddress}}{{end}} ports={{range $p,$b := .NetworkSettings.Ports}}{{$p}}={{range $b}}{{.HostPort}}{{end}} {{end}}' "$id" </dev/null; done | cut -c1-230
echo "-- the decisions file, if any"; cat deployments/caddy-route-decisions.conf 2>/dev/null || echo "none"

echo; echo "== C5 database and queues"
pg=$(dco ps -q postgres 2>/dev/null)
pq() { dx "$pg" psql -XqAt -U postgres -d school_kit -c "$1" 2>&1; }
pq "SELECT 'postgres major', current_setting('server_version_num')::int/10000"
pq "SELECT 'migrations total / unfinished', count(*), count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) FROM _prisma_migrations"
pq "SELECT 'wal archiver failing', coalesce(last_failed_time > last_archived_time, false) FROM pg_stat_archiver"
pq "SELECT 'app_user super / bypassrls', rolsuper, rolbypassrls FROM pg_roles WHERE rolname='app_user'"
pq "SELECT 'webhooks unprocessed / stale>10m / dead / claimed now', count(*) FILTER (WHERE processed_at IS NULL AND dead_at IS NULL), count(*) FILTER (WHERE processed_at IS NULL AND dead_at IS NULL AND received_at < now()-interval '10 minutes'), count(*) FILTER (WHERE dead_at IS NOT NULL AND processed_at IS NULL), count(*) FILTER (WHERE processed_at IS NULL AND dead_at IS NULL AND claimed_until > now()) FROM paystack_webhook_inbox"
pq "SELECT 'duplicate paystack refs', count(*) FROM (SELECT 1 FROM payments WHERE paystack_reference IS NOT NULL GROUP BY school_id, paystack_reference HAVING count(*)>1) d"
pq "SELECT 'payments over-allocated', count(*) FROM payments WHERE allocated_kobo IS NOT NULL AND allocated_kobo > amount"
rd=$(dco ps -q redis 2>/dev/null)
n=0; for k in $(dx "$rd" redis-cli --scan --pattern 'bull:*:active' 2>/dev/null | tr -d '\r'); do n=$((n + $(dx "$rd" redis-cli llen "$k" 2>/dev/null | tr -d '\r'))); done
echo "active queue jobs: $n"

echo; echo "== C6 runtime gates (must all be off), newest off-site dumps, disk"
ap=$(dco ps -q api 2>/dev/null)
for k in MESSAGING_PAID_ENABLED MESSAGING_LEGACY_SMS_ENABLED MESSAGING_LEGACY_SMS_MIGRATION_MODE MESSAGING_TERMII_REPORTS_ENABLED; do printf '%s=%s\n' "$k" "$(dx "$ap" printenv "$k" 2>/dev/null)"; done
if [ -n "$sc" ]; then dx "$sc" sh -c '. /ops/env.sh; rclone lsf --files-only "backup:${BACKUP_BUCKET}/dumps/daily"' 2>/dev/null | sort | tail -n 4; fi
df -h /var/lib/docker /opt/school-kit 2>&1 | cut -c1-100
echo; echo "== PROBE: the exact baseline. Copy everything from the next line to PROBE-END and give it back; it holds no secret"
for svc in api render-worker web portal cbt; do
  c=$(dco ps -q "$svc" 2>/dev/null); [ -n "$c" ] || continue
  iid=$(docker inspect -f '{{.Image}}' "$c" </dev/null)
  rd=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$iid" </dev/null 2>/dev/null | grep "school-kit-$svc@" | head -n 1)
  lab=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$iid" </dev/null 2>/dev/null)
  echo "PROBE image $svc ${rd:-NONE}"; echo "PROBE label $svc ${lab:-NONE}"
done
docker image ls --digests --no-trunc --format '{{.Repository}} {{.Digest}} {{.ID}}' </dev/null | grep 'school-kit-migrate' | while read -r repo dig id; do
  lab=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id" </dev/null 2>/dev/null)
  echo "PROBE migrate-image $repo@$dig ${lab:-NONE}"
done
echo "PROBE pg_major $(dx "$pg" psql -XqAt -U postgres -d school_kit -c "SELECT current_setting('server_version_num')::int/10000" 2>/dev/null)"
dx "$pg" psql -XqAt -U postgres -d school_kit -c "SELECT 'PROBE migration '||migration_name||' '||checksum||' '||CASE WHEN finished_at IS NOT NULL THEN 't' ELSE 'f' END||' '||CASE WHEN rolled_back_at IS NOT NULL THEN 't' ELSE 'f' END FROM _prisma_migrations ORDER BY migration_name" 2>/dev/null
for f in invoice-565.override.yml releases/25e54017aa0d41870ab3988f1c55be3d00cab54e/candidate.yml; do [ -r "$f" ] && echo "PROBE overlay $f"; done
echo "PROBE-END"
echo "== done: nothing was changed, nothing was written"
} 2>&1
```

The last section, `PROBE`, is machine-readable: paste its lines back and the baseline manifest is built from them with
`scripts/release/baseline-manifest.sh probe.txt baseline.json` (it refuses unless every image has a registry digest, the migration
runner matches the API's commit, and the server's `_prisma_migrations` rows equal that commit's migrations exactly). If the
migration runner image is not on the server, add `--migrate-image ghcr.io/voclain1/school-kit-migrate@sha256:...` from the release
that built that commit.

How to read it: C1 idle; C2 `config rc=0`, no `MISSING:` image, one `crond`, original `ops` not running; C3 the host and
container `device inode sha` lines identical, and the site-file lists identical; C4 one block each for API, web and portal,
and every route you do not recognise explained (a route to `api`, `render-worker`, `postgres`, `redis`, `ops*` outside the three
managed hosts, or marked `DYNAMIC`, must be fixed in the Caddyfile; front-end routes such as `cbt` and `landing` each need one
`accept-live` line); C5 `unfinished` 0, archiver `f`, `app_user` `f f`, no stale or dead webhooks, no duplicate references, 0
active jobs; C6 every gate `off`, a dump from the last 26 hours, free disk.

## 4. Go / no-go

**Go** for the next step (not for a release) when all of: C1 idle; C2 as expected; C3 pairs and lists identical; C4 prints
one block each and every non-School-Kit-owned route is understood and decided; C5 shows no unfinished migration and
a healthy archiver; C6 gates `off`, a recent dump, free disk.

**No-go** on any of: a route to a writer outside the three managed hosts; a dynamic upstream; C3 mismatch (fix the mount
first: recreate Caddy on the intended file); an unfinished migration; a gate not `off`.

## 5. Sequence after a go (each step is the owner's; none was done)

1. Merge #570 after independent approval. Nothing deploys on merge.
2. GitHub environments and secrets as in runbook §9 step 2.
3. Write `deployments/caddy-route-decisions.conf` from C4 (front ends only, one line each, with a reason).
4. `release.yml` action `plan` (installs the tools; prints `NO_BASELINE`).
5. Build a manifest for the commit **currently running** and `adopt` it. Adopt now runs the full internal and edge
   acceptance and refuses, recording nothing, if the system is not fully ready.
6. `release.sh status` and `monitor.sh` green; `cleanup.sh` as a dry run.
7. First release: application-only, hand-dispatched, watched. Then a rehearsed rollback in a quiet hour. Then an additive
   schema release. Only then a data or breaking one, and only then think about automation.

## 6. Not done, on purpose

No production access, no adoption, no manifest for production, no workflow dispatch, no `AUTO_ENABLED`, no change to
Caddy, Compose, secrets or any running container, no application image rebuilt or redeployed, no migration file or
checksum touched, no messaging provider activated.
