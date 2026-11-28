# Release qualification evidence: 2026-11-27

What was run, how failures were injected, what it found, and what it does **not** prove. The
procedure is `scripts/release-qualification/run.sh`; the `release-qualification` workflow runs it
whenever the tooling changes, weekly, and on demand. Raw logs for every scenario are the workflow's
`qualification-evidence` artifact.

## 1. The environment

| Part | Real or stand-in |
|---|---|
| PostgreSQL 18.7 (`postgres:18-alpine`) | **real** |
| Redis 7.4 (`redis:7.4-alpine`), BullMQ-style `bull:*:active` lists | **real** |
| Caddy 2.10.2 with **the repository's own `infra/vps/Caddyfile`**, plus a BetGenius site and a custom school domain as separate site files | **real** |
| Docker Compose project with the same service names, restart policies and loopback ports as `infra/vps/docker-compose.yml`, including the `ops-pinned` override and the stopped original `ops` | **real**, a twin of production's shape |
| Image registry (`registry:2` on localhost:5000): every image has a real `@sha256` digest, and the registry can really be stopped | **real** |
| Backup scheduler: a PostgreSQL 18 client image with real `pg_dump`, `pg_restore` and `crond`; `rclone` is a file-backed stand-in | real tools, stand-in object store |
| Migration runner: records `_prisma_migrations` rows the way Prisma does (SHA-256 of `migration.sql`; a failing migration leaves `finished_at` NULL) | stand-in with the real contract |
| Application images (api, render worker, web, portal) | **stand-ins** (a tiny HTTP server with the real health paths; behaviours `good`, `slow`, `unhealthy`, `crash` are baked in, so a bad release is a different digest) |
| Money tables | fictional, with the column names the acceptance queries read |

No real school, parent, payment, message, provider or credential is involved; every secret in the
fixtures is a fictional literal and the harness asserts none leaks into logs.

## 2. How faults are injected

By real means wherever one exists: `kill -9` of the release process at a recorded phase; killing the
launching session; `docker stop` of the registry; `docker restart` of Caddy and of Redis; `docker rmi`
of an image after its container was replaced; real rows in `paystack_webhook_inbox` and real `LPUSH`
into a BullMQ active list; real SQL that makes a migration fail; a real stand-in image that cannot
start; one that boots and never becomes healthy. Four faults have no safe real equivalent in a shared
sandbox and are switched on only under `RELEASE_QUALIFICATION=1` (no production path sets it): a
corrupted override file, a truncated maintenance Caddyfile, a pause at a phase boundary, and pretending
a rollback image is absent at the start of a release. Disk exhaustion is exercised through the
release's free-space floor, not by filling a disk.

## 3. Results

Final run on the code in this pull request, 2026-11-27 (PostgreSQL 18.7, Caddy 2.10.2, Docker Compose,
local registry):

| Scenario | What | Result | Time |
|---|---|---|---|
| s01 | application-only release: scoped, maintenance-free, no protected restarts | PASS | 75s |
| s02 | additive schema release: approval gate, no maintenance, checksum recorded | PASS | 79s |
| s03 | data-migration release: persistent maintenance, verified dump, other sites untouched | PASS | 69s |
| s04 | interrupted deployment (SIGKILL): durable state, closed ingress, resume | PASS | 185s |
| s05 | SSH connection loss: detached release survives; hung-up release resumes | PASS | 118s |
| s06 | Caddy restart during maintenance: maintenance persists | PASS | 74s |
| s07 | partial configuration writes: corrupt override and truncated Caddyfile | PASS | 55s |
| s08 | registry unavailable: stops before any change | PASS | 71s |
| s09 | failed application startup: automatic local rollback with the registry down; redacted diagnostics | PASS | 97s |
| s10 | failed front-end readiness: whole release rolled back | PASS | 105s |
| s11 | failed migration: unresolved-migration gate, resolve, corrected release | PASS | 92s |
| s12 | concurrent deployments: one runs, the other is refused | PASS | 63s |
| s13 | pending webhook deliveries: claimed holds, stale backlog blocks, nothing lost | PASS | 86s |
| s14 | active background jobs: never stopped mid-job | PASS | 73s |
| s15 | insufficient disk: refused before pulling or changing anything | PASS | 29s |
| s16 | failed rollback: maintenance on, operator alert, operator recovery | PASS | 103s |
| s17 | protected infrastructure changed mid-release: stop safely | PASS | 84s |
| s18 | breaking migration + failed start: fix-forward, never an unsafe rollback | PASS | 117s |
| s19 | transient startup, automation switches, cutover exclusion | PASS | 167s |
| s20 | automated acceptance: every genuine failure class is detected | PASS | 136s |
| s21 | cleanup and monitor | PASS | 110s |
| s22 | scoped build: only the changed unit is restarted; unchanged units keep digest and commit | PASS | 53s |
| s23 | tool installer: verified, atomic, never under a running release | PASS | 4s |
| s24 | incident: stdin swallowed by a subprocess (reproduced with real containers) and made impossible | PASS | 124s |
| s25 | premature exit, including status 0, is a failure; acceptance must be durably recorded | PASS | 164s |
| s26 | partial Caddyfile write, Caddy restart onto it, recovery from the durable record | PASS | 74s |
| s27 | route-group renumbering on real Caddy: ignored; a real routing change: caught | PASS | 70s |
| s28 | lifecycle gauntlet: kill, Caddy restart, torn Caddyfile, resume, rollback with the registry down | PASS | 156s |

| s29 | FINDING 1: maintenance off by hand cannot bypass the readiness gates (webhooks, money, applications, infrastructure, backups, runtime gates); refused over an unfinished release | PASS | 209s |
| s30 | FINDING 3: Caddy recovery repairs an interrupted write; an unrelated edit, a replaced file and a tampered record are never overwritten | PASS | 203s |
| s31 | FINDING 2: every rollback closes ingress and drains writers before any stop; a failed stop is never ignored | PASS | 509s |
| s32 | FINDING 4: COMPLETE needs a record matching release id and manifest checksum (adopt, NOOP, normal, resume, status, monitor, poller) | PASS | 132s |
| s33 | FINDING 5: unreadable Caddy admin configuration fails release acceptance; the monitor reports it as degraded | PASS | 121s |
| s34 | FINDING 6: route accounting before maintenance; unclassified routes that reach School Kit are rejected | PASS | 152s |

| s35 | FINAL REVIEW 1: route accounting resolves services, aliases and addresses; unknown and dynamic upstreams fail closed; a decision never covers a writer | PASS | 49s |
| s36 | FINAL REVIEW 2: Caddy bind-mount source, device, inode and content verified in every state; an unverifiable mount blocks mutation | PASS | 286s |
| s37 | FINAL REVIEW 3: adopt and NOOP records reflect the checks performed; the retained manifest must exist and match | PASS | 88s |

**37 of 37 scenarios passed; 509 individual checks passed, 0 failed** (final code, 2026-11-28; one full run plus a re-run of s29 whose
first run failed only because its own scenario now restarts infrastructure before a later step, fixed by reordering it)
**(earlier text, 34 scenarios, 449 checks, kept for the record:)**
**34 of 34 scenarios passed; 449 individual checks passed, 0 failed** (the final code, 2026-11-28; the 28 earlier
scenarios were preserved, with the changes in §4b). They ran as one full run plus targeted re-runs of s05, s06 and s20:
the full run's only failures were three race conditions in the harness itself (§4b), each fixed in the scenario. The wall time of a scenario
includes building a fresh stack and, for the faulted ones, waiting out the timeouts the scenario sets.

## 4. What the qualification found (and what was done)

The first complete run passed 15 of 21 scenarios. The six failures were not noise. They were real
defects, found by running the failure paths against real infrastructure, and all are fixed and proved
by the table above.

| # | Found by | Defect | Fix |
|---|---|---|---|
| 1 | s07 | **A truncated maintenance Caddyfile was accepted.** A file holding only a comment is a valid Caddyfile, so `caddy validate` passed, Caddy loaded an empty configuration and the edge served nothing. The release noticed the edge was not answering 503 but returned without restoring the original; the "rolled back" release left the site dark | The generated file must equal exactly what the rewriter would produce from the original (`maintenance-verify`); the bytes written are compared with `cmp`; every failure after the edge changed restores the original; **rollback itself now restores and proves the edge** (Caddy routing through the real proxy, every site file byte-identical) |
| 2 | s11 | After a failed additive migration the rollback was correct, but post-rollback acceptance counted the failed (unfinished) row as "database ahead of release" and declared ROLLBACK_FAILED | A failed row is unresolved, not applied: it blocks the *next* release until `resolve-migration`, and no longer makes the database "ahead" |
| 3 | s17 | After a *successful* data migration followed by a safe rollback, acceptance judged the database against the old manifest, which does not know the migration, and declared ROLLBACK_FAILED | Rollback acceptance classifies the extra migrations from the failed release's manifest (the compatibility the rollback check had just proved) |
| 4 | s18 | **A fix-forward could not start.** Preflight treated the maintenance window left on deliberately as a stale one, checked drift against a recorded release that by definition is not running, and fingerprinted the Caddy files while they were in maintenance (so they could never match after reopening) | A fix-forward skips the drift and API-gate checks until after the switch (acceptance runs them in full), accepts its own maintenance window, and fingerprints the *original* files |
| 5 | s11 (a regression of mine, introduced while fixing 1-3) | A `grep` with no match under `errexit` + `pipefail` ended the failure handler silently and left the state half-way | `|| true`; the failure handler is now covered by every failure scenario |
| 6 | s16 | `release.sh rollback` after ROLLBACK_FAILED targeted "previous" instead of restoring the current release | In ROLLBACK_FAILED the target is the release that was running |
| 7 | s17 | An alert said a release stopped but not why | Alerts carry the last problem recorded |
| 8 | harness | The migration stand-in did not honour the real image's `migrate <command>` entry; the harness overrode the disk floor it was testing; one scenario compared against an older manifest; Docker will not delete an image a running container uses, so "rollback image missing" can only happen after the old container is replaced | Fixed; the scenarios now remove the image at that moment, for real |

The 61 unit tests in `infra/vps/release/test_release_tool.py` cover the classifier, manifest
validation, planning, rollback compatibility, scoped builds, redaction and the Caddy rewriter,
including the truncation case from #1.

## 4a. The 2026-11-27 production incident, reproduced and closed

A deployment script fed to bash through a heredoc was truncated when `docker compose exec -T`
forwarded the shell's stdin to Redis and consumed 1,916 bytes of it. Bash reached end-of-file and
exited 0 while production stayed in maintenance. s24a reproduces this on real containers (exit 0,
completion marker absent); the same sequence run from a file, with stdin closed, completes.

| # | Lesson | Where it is enforced | Proved by |
|---|---|---|---|
| 1 | Run scripts from files, not stdin-fed heredocs | installer is copied then run by path; `snapshot.sh` is `docker cp`'d; `stdin-safety.test.sh` rejects heredoc/pipe-fed shells | s24, s23, `stdin-safety.test.sh` |
| 2 | Isolate stdin of non-interactive subprocesses | `exec </dev/null` at every entry point (except interactive `approve`), `ssh -n` | s24 |
| 3 | Any premature exit, even 0, is a failure unless acceptance is durably recorded | EXIT trap `premature_guard` exits 9; COMPLETE needs `accepted=true` and `acceptance/<id>.json`; the poller treats COMPLETE without it as exit 9 | s25, `poll-release.test.sh` |
| 4 | Persisted phases, deterministic interruption recovery | phase machine, `resume` | s04, s05, s25, s28 |
| 5 | Maintenance survives an unexpected Caddy restart | maintenance is a rewritten Caddyfile, not a runtime change | s06, s26, s28 |
| 6 | Partial Caddyfile writes are repairable | `caddy.record.json` (hashes of original and maintenance files) written before any change; `caddy_recover` | s07, s26, s28 |
| 7 | Custom school domains and unrelated sites preserved (BetGenius) | only School Kit's host blocks and the school-address site are touched; others re-checked byte for byte | s03, s20, s26, s27, s28 |
| 8 | Auto-generated Caddy route-group ids do not mask or fake routing changes | per-site comparison with group renaming by first appearance; group structure still compared | s27 (real Caddy renumbered group9 to group7), unit tests |
| 9 | Rollback needs no GHCR | rollback uses local images only; the single `docker pull` is in staging, guarded statically | s09, s28 |
| 10 | Full lifecycle on real Docker, Redis, PostgreSQL, Caddy, with interruption and failure injection | `scripts/release-qualification/run.sh` | all 28, especially s28 |

## 4b. Review findings of 2026-11-28

| # | Finding | Fix | Failure injection |
|---|---|---|---|
| 1 | `maintenance off` bypassed every gate | `maintenance_off_gated`: refused over any unfinished release, then the internal acceptance (images, protected infrastructure, migrations, money and webhooks against the baseline, backups, gates, health, workers), then the edge is checked and the window re-closed if it fails | s29: stale webhooks, duplicate Paystack reference, over-allocation, a gate, a stopped application, a stopped scheduler, a stale backup, a restarted Redis, an unfinished and a running release |
| 2 | Rollback stopped containers without closing ingress or draining; stop failures were ignored | `rollback_protect` (route accounting, ingress, drain, then stops); `stop_service` fails on a failed or ineffective stop, in the switch and the rollback | s31: pause before the first stop and observe 503 and the journal order; an active job holds the rollback (exit 7, nothing stopped); `stop_fails_*` and `rollback_stop_fails_*` |
| 3 | Recovery could overwrite an unrelated edit | durable record with checksums, inodes and a pending/done write intent; `caddy-classify`: repair only a pending, same-inode, container-visible, strict-prefix write; otherwise refuse everywhere | s30: a real interrupted write (repaired), a hand edit, a replaced file, a tampered saved copy (all refused, bytes untouched); unit tests |
| 4 | `accepted=true` was trusted | `acceptance-check`: record exists and names this release id and manifest checksum, the kept manifest matches; used by adopt, NOOP, completion, resume (re-runs acceptance), status, monitor, cleanup and the poller (which also checks the id and checksum it started) | s32: wrong checksum, wrong id, missing, state tampered, malformed, kept manifest changed; poller exit codes; unit tests |
| 5 | An unreadable Caddy admin endpoint was a warning | release acceptance fails closed; only the monitor reports DEGRADED verification | s33 (`caddy_admin_unavailable`) |
| 6 | Production school-domain routes were not accounted for | `caddy-route-audit` over `caddy adapt` before any maintenance (preflight, quiesce, rollback, manual `maintenance on`); unclassified affected routes, missing site hosts and unresolvable addresses are rejected; operator decisions live in `deployments/caddy-route-decisions.conf` | s34; unit tests |

Harness races found by the full run, all in the scenarios and not in the tooling, and fixed there: s05 killed its "SSH
session" before the detached child had left the adopt-time COMPLETE state, then started the next release before the
finished one let go of its lock; s20 named the backup's dump and marker from two clock reads that could straddle a
second; s06 failed only because s05's leftover process was still running. s28 step 3 now uses a real interrupted write
(`kill_in_caddy_write` on a resumed release) instead of an outsider's torn file, which finding 3 correctly classifies as an
unrelated edit. s05 must not be started under `nohup` (it ignores SIGHUP, which s05 sends); the harness is launched with `setsid`.

## 4c. Final review findings (2026-11-28)

| # | Finding | Fix | Failure injection |
|---|---|---|---|
| 1 | Route accounting judged upstreams by the spelling of their names; an exception could leave a path to a writer | Upstreams resolved against `docker inspect` of every container (names, compose services, aliases, addresses, published ports): writer / front end / other project / unknown / dynamic. Unknown and dynamic fail closed; a decision covers front ends only and never a writer; `accept-external` must name the exact upstream and never a local address; `landing` counted as a front end | s35: an alias of the portal on another network, the API by container name and by IP, render-worker, Redis, dynamic upstreams, an unknown host, an unpublished loopback port, another project's container; 17 new unit tests |
| 2 | The Caddy mount was only judged in the partial-write branch | `caddy_mount_ok` before every mutation (apply, recover, restore, maintenance on) and in edge acceptance and the monitor: mount source, device, inode, Caddyfile content, every site file's content; a container that is not running or cannot be inspected blocks | s36: a replaced file in the original state and while a window is open (resume, rollback and maintenance off all blocked, host bytes untouched, recovery after the container is recreated), an injected unverifiable mount, Caddy stopped; 9 unit tests |
| 3 | Adopt wrote an `internal+edge` record after two checks, NOOP after none | `full_readiness` (internal and edge acceptance, baselines and Caddy snapshots first) before either records anything; the record lists the checks that ran (`scope`, `checks`); the retained manifest must exist and match; a narrower record is invalid | s37: adopt and NOOP refused over a duplicate Paystack reference with no record written, completing once ready; missing retained manifest; internal-only record; 3 unit tests |

## 4d. The cancelled hosted run (46181991888), and the shards

The hosted run on `42d6048` was not cancelled by a failure or by a newer push: its `Run every scenario` step ran 75 min 08 s
and the job's `timeout-minutes: 75` ended it, with 31 scenario logs uploaded and none failing. One serial run of 37 scenarios
(about 62 minutes on a four-core machine) no longer fits the limit on a hosted runner. The workflow now runs the scenarios in
three parallel shards (14, 14 and 9 scenarios, each 90 minutes, each with its own stack) and a final job `real-stack
qualification` that needs all three. A step in the `unit` job fails if the matrix and `scenarios.sh` do not name every
scenario exactly once. No scenario or assertion changed.

## 4e. Adoption ordering (2026-11-28)

Found while preparing the production baseline: `adopt` overwrote the recorded overlays, `current`, `previous` (it deleted it) and
the protected-infrastructure baseline, and wrote the retained manifest and Caddy snapshots, BEFORE running the readiness checks, and
`full_readiness` wrote the acceptance scopes into the state. A refused adoption therefore left an unaccepted baseline in
place and discarded the release history. Now everything is built in `deployments/adopt.candidate/` and committed only after every
check passed (files, retained manifest, `previous`, `current`, state, in that order); `acceptance_check` additionally requires that a
`COMPLETE` state names the release that is `current`, so a crash inside the commit window reads as INTERRUPTED. s38 compares every
file under `deployments/` before and after a refusal for a readiness failure, an unreadable overlay, an overlay compose rejects and a
manifest for something that is not running, then shows rollback still works and a successful re-adoption keeps the old release as
`previous`. Identity of a running image is now its image ID, not the spelling of its reference, so a server running by tag can be
adopted without recreating anything (s39). `scripts/release/baseline-manifest.sh` builds the baseline from a read-only probe
and refuses on any disagreement (16 tests).

## 5. Measured behaviour

Measured on the final run (a laptop-class sandbox with four cores; the real VPS and real images will
differ, so read these as shape, not promise):

| What | Measured |
|---|---|
| Application-only release, all four services, start of staging to "live" including acceptance and the money checks | **44 s** (scenario s01) |
| Edge availability during that release (a probe every ~0.25 s on the web app and on the API, through Caddy) | web: 0 failed of 207 samples. API: 0 failed of 207 samples (a sub-second recreate can fall between samples) |
| Edge availability during an additive schema release (API probed) | 6 failed of 235 samples; **longest gap 1.3 s**, the API container's stop and recreate (s02) |
| A release whose API cannot start: from switching to the previous release serving again | health wait 48 s (the scenario's own limit) + **20 s** to roll back and re-verify from local images (s09, with the registry down) |
| A release whose front end boots but never becomes ready: switch to restored | 52 s wait + **26 s** rollback of API, worker and web (s10) |
| Maintenance window (data migration) | ingress closed, API and worker stopped, off-site dump written, read back and checksum-verified, migration, switch, acceptance, ingress reopened; the API host answered 503 with `Retry-After: 120` and BetGenius and the custom school domain answered 200 throughout (s03) |
| Interrupted at a phase boundary with `kill -9`, then `resume` | state shows the last completed phase; ingress stayed closed across the crash; resume finished the release and applied the migration exactly once (s04) |
| A corrupt override or a truncated maintenance Caddyfile | refused before use; the live `release.override.yml` and the Caddyfile are byte-identical to before and the edge keeps serving (s07) |
| Time to detect each integrity failure (duplicate Paystack reference, over-allocation, invoice/instalment mismatch, webhook backlog, new dead letter) with a 20 s startup window configured | each under 15 s: integrity checks are not retried (s20) |

## 6. What this does not prove

- **The real application images.** Start-up (migrations at boot, queue connections, graceful shutdown
  inside the 60 s stop grace) is exercised only by the first real release. The stand-ins prove the
  orchestration, not the application.
- **The production Caddyfile.** The tool refuses unless it finds exactly the three School Kit host
  blocks; whether the server's file has them has not been read (activation checklist step 3).
- **The production object store.** `rclone` was a file-backed stand-in; the real dump and read-back
  path is the one `cutover.sh` already uses, but it was not run here.
- **The GitHub workflows end to end.** They need the production secrets and a host. Their logic is in
  tested scripts (`poll-release.sh`, `service-inputs.sh`, `release_tool.py`, `install.sh`); the YAML is
  parsed and linted but unproven until the first manual dispatch.
- **Timing at scale.** One school-sized database. A large `pg_dump` window, and `lock_timeout` behaviour
  under production write load, are not measured.
- **Classification of future migrations.** The classifier is a heuristic over SQL text and is
  deliberately strict (anything it cannot place is `breaking`), but a migration it calls `additive`
  could still surprise an older release. The approval gate and the restore point are the backstop.
