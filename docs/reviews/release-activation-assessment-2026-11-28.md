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

## 3. Read-only checks for the owner (run on the server; none writes)

Run as the deploy user in `/opt/school-kit`. Every command only reads. Do not run `release.sh` yet: it is not installed.

```bash
# C1  Is the cutover tool idle? (must print nothing, NONE or REOPENED)
cat release/state 2>/dev/null; docker compose ps --format '{{.Service}} {{.State}} {{.Image}}'

# C2  Protected infrastructure and the scheduler (one cron, original ops stopped, backup.env present)
docker compose ps -a --format '{{.Service}} {{.State}}' | sort
docker top "$(docker compose ps -q ops-pinned)" -eo pid,args | awk 'NR>1{print $2}' | sort | uniq -c
ls -l backup.env backup-ops.override.yml

# C3  Caddy: the mounts, and device:inode and content on both sides of them
docker inspect -f '{{json .Mounts}}' "$(docker compose ps -q caddy)"
stat -c '%d %i %n' Caddyfile; docker compose exec -T caddy stat -c '%d %i %n' /etc/caddy/Caddyfile </dev/null
sha256sum Caddyfile sites/*.caddy; docker compose exec -T caddy sh -c 'sha256sum /etc/caddy/Caddyfile; find /etc/caddy/sites -maxdepth 1 -name "*.caddy" -exec sha256sum {} +' </dev/null
# the two device:inode pairs must be identical; the sha256 lists must be identical

# C4  The edge: exactly one block each for API, web and portal; every other site and where it goes
grep -Fxc '{$API_HOST} {' Caddyfile; grep -Fxc '{$WEB_HOST} {' Caddyfile; grep -Fxc '{$PORTAL_HOST} {' Caddyfile    # each must print 1
ls -l sites/; grep -n -E '^[^[:space:]#(}].*\{$|reverse_proxy|import upstream|dynamic|respond|redir' Caddyfile sites/*.caddy
docker compose exec -T caddy caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null | python3 -c '
import json, re, sys
c = json.load(sys.stdin)
for srv in c["apps"]["http"]["servers"].values():
    for r in srv.get("routes", []):
        hosts = [h for m in r.get("match", []) for h in m.get("host", [])]
        print(hosts or "(any host)", sorted(set(re.findall(r"\"dial\": \"([^\"]+)\"", json.dumps(r)))))'
# every host that lists api/render-worker/redis/postgres/ops/... as an upstream must be fixed in the Caddyfile (no decision covers it);
# every host that lists web/portal/cbt/landing needs one "HOST accept-live REASON" line unless it is the API/web/portal host or the school-address wildcard

# C5  Database: migrations applied, none unfinished, WAL archiver healthy, runtime role unprivileged
docker compose exec -T postgres psql -XqAt -U postgres -d school_kit -c "SELECT count(*), count(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL) FROM _prisma_migrations" </dev/null
docker compose exec -T postgres psql -XqAt -U postgres -d school_kit -c "SELECT coalesce(last_failed_time > last_archived_time, false) FROM pg_stat_archiver" </dev/null
docker compose exec -T postgres psql -XqAt -U postgres -d school_kit -c "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='app_user'" </dev/null

# C6  Gates, backups, disk, what runs
for k in MESSAGING_PAID_ENABLED MESSAGING_LEGACY_SMS_ENABLED MESSAGING_LEGACY_SMS_MIGRATION_MODE MESSAGING_TERMII_REPORTS_ENABLED; do
  printf '%s=%s\n' "$k" "$(docker exec "$(docker compose ps -q api)" printenv "$k" 2>/dev/null)"; done      # each must be off
df -h /var/lib/docker /opt/school-kit | tail -n +2
docker compose ps --format '{{.Service}} {{.Image}}'   # the digests to build the baseline manifest for
```

Do **not** paste the outputs of C4 or C6 anywhere public: hostnames of custom school domains are not secrets, but treat the
whole output as internal.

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
