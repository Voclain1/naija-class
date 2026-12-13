# Online exams (CBT) — VPS activation, qualification and rollback

Replaces the Fly.io / Vercel / Neon runbook (retired with the VPS move,
`docs/runbooks/vps-migration.md`). Spec: `docs/modules/cbt.md`. Tracking issue: #590.

> **Status ladder — never skip a rung, never report a higher one than the evidence.**
> 1. **Built** — code is in `main`, CI green.
> 2. **Deployed** — `cbt.schoolkit.ng` serves the exam app over HTTPS and the API answers its two routes.
> 3. **Synthetic-qualified** — §5 load stages passed against the real server with a fictional school.
> 4. **Lab-qualified** — §6 dry run passed on a school's real computers.
> 5. **Ready for real exams** — 1–4 plus the owner's sign-off (§9).
>
> No real exam is sat online below rung 5.

---

## 1. What runs where (today, VPS)

| Piece | Where | State before activation |
|---|---|---|
| Exam app (`apps/cbt`, static Next.js) | compose service `cbt`, profile `cbt`, host port `127.0.0.1:3003`, Caddy site `cbt.schoolkit.ng` → `cbt:3000` | **Off.** Profile off, no `sites/cbt.caddy`, no image in any manifest |
| Delivery API (`GET …/cbt-delivery/:slug/packs/:code`, `POST …/sittings/:id/answers`) | the **ordinary `api` container** at `api.schoolkit.ng` | Already deployed with every release. Needs `CORS_ORIGIN_CBT` |
| Staff screens (schedule, invigilator sheet, results) | `web` | Live |
| Database / Redis | the same PostgreSQL 18 and Redis as everything else | No change |

There is **no separate exam-service container** on the VPS and this runbook does not add one (§4).
`apps/api/fly-cbt.toml`, `.github/workflows/deploy-cbt.yml` and `API_MODE=cbt-delivery` are Fly-era;
`API_MODE=cbt-delivery` still works and is the isolation option if §4's triggers are met.

A lab computer **downloads its exam once**, ahead of time (~190 kB for 500 candidates × 40 questions × 4
versions), then sends a small signed snapshot about every 30 s. 500 computers ≈ 1,000 syncs a minute.

## 2. Why first-time activation is NOT a routine release

`release.yml` ships only units the server has already run, preserves Caddy, and refuses to touch
topology (`docs/runbooks/automated-release.md`). Activating the exam app changes topology three ways:

1. a **new container** (`cbt`) — a routine release never builds a unit absent from the previous manifest.
   Finding (this PR): `release.yml` had no way to ask for it, so the first image could never be built.
   It now has a `with_cbt` input (default off) that passes `--with-cbt` to `need-build`;
2. a **new Caddy site** (`sites/cbt.caddy`) — the release tool never writes Caddy, and its route
   accounting **rejects an undecided route to a front end** before any maintenance window can start. It also
   fails closed while nothing answers to the site's upstream (`cbt:3000`), so a release that needs maintenance
   cannot be the one that first creates the exam app: the activation release is application-only, and the
   written decision is accounted for once the container runs. Caddy answers a host with **no** site with an
   **empty 200**, so acceptance requires a non-empty body from the exam host, not a status alone;
3. **new settings** (`CBT_ENABLED=true`, `CBT_HOST`, `cbt.env`, and `CORS_ORIGIN_CBT` on the API).

Do **not** use `deploy.sh`/`deploy-vps.yml` for this: they are rehearsal-only and refuse a live server.

## 3. Pre-flight (read-only; nothing here changes the server)

Run on the VPS as the operator. Record outputs in the evidence report; **never paste secrets**.

```bash
cd /opt/school-kit
release-tools/release.sh status                  # a baseline is adopted; state COMPLETE
release-tools/monitor.sh                         # exit 0
docker compose ps --format '{{.Service}} {{.State}} {{.Health}}'
grep -E '^(CBT_ENABLED|CBT_HOST|API_HOST|PG_MAJOR)=' deploy.env      # values only, no passwords
ls sites/; cat deployments/caddy-route-decisions.conf 2>/dev/null
dig +short cbt.schoolkit.ng; curl -sI https://cbt.schoolkit.ng | head -3          # expect: not yet served
curl -s https://api.schoolkit.ng/api/v1/health
free -m; df -h /; nproc; docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}'
docker compose exec -T postgres psql -U postgres -d school_kit -c "select count(*) from pg_stat_activity" \
  -c "show max_connections"
```

Proceed only if: baseline COMPLETE; `monitor.sh` clean; last nightly backup verified (`monitor.sh`
reports age); `api` is healthy; **free memory ≥ 1 GB and idle CPU** (the `cbt` container is a static Next
server, ~150–250 MB).

> Production state could not be inspected from the engineering session (no server access). These
> commands are the inspection; the answers are the owner's/operator's to record.

## 4. Isolation decision (measured, not guessed)

Dev-box measurement, 2026-12-06 (4 vCPU shared by Postgres, Redis, API and the load generator;
PostgreSQL 16 locally, so **indicative only** — the real numbers are §5's). One school, 500 candidates,
40 questions, 4 versions, stagger over 30 s, 3 syncs each, normal-API probe (`GET /health/db`, a real
query through the same connection pool) once a second:

| Stage | Topology | download p95 | sync p95 | probe p95 | lost / failed |
|---|---|---|---|---|---|
| 100 | shared `api` | 414 ms | 15 ms | 5 ms | 0 |
| 200 | shared `api` | 536 ms | 12 ms | 4 ms | 0 |
| 500 | shared `api` | 1,047 ms | 11 ms | 4 ms | 0 |
| 500 | separate `cbt-delivery` process | 1,247 ms | 10 ms | 4 ms | 0 |

No measurable contention at ≤500, so **keep the delivery routes on the main `api`** — no paid capacity,
no new service, no release-tool change. Add isolation (start a second `api` container with
`API_MODE=cbt-delivery`, own host, `NEXT_PUBLIC_API_URL` on the exam app pointing at it — a topology
change needing its own review, because the release tool's service list is fixed) **only if** during §5 or a
real exam: probe p95 on the normal API rises > 3× its idle value, or `pg_stat_activity` waiting > 5 for
> 10 s, or API CPU > 80 % sustained.

What the audit found and fixed (all with specs): see §10.

## 5. Activation (first time) — operator, in a quiet hour, outside any exam period

Each step is reversible by the matching step in §8. **Take no step until §3 is clean.**

1. **DNS.** In Cloudflare add `cbt.schoolkit.ng` (proxied; SSL "Full (strict)"; "Always Use HTTPS" OFF as
   for the other hosts). Do not add a wildcard.
2. **GitHub secret `CBT_ENV_FILE`** (if absent) containing exactly:
   `NEXT_PUBLIC_API_URL=https://api.schoolkit.ng/api/v1`. It is baked into the image at build; check the
   value, because a wrong one needs a rebuild (CLAUDE.md: recreated projects lose env silently).
3. **API CORS.** Add `CORS_ORIGIN_CBT=https://cbt.schoolkit.ng` to the server's `api.env`, then recreate
   **only `api`** (`docker compose up -d --no-deps --no-build --pull never api`). Exam syncs from the
   browser fail with a CORS error without it. Verify:
   `curl -si -H 'Origin: https://cbt.schoolkit.ng' -X OPTIONS https://api.schoolkit.ng/api/v1/cbt-delivery/x/packs/AAAAAA | grep -i access-control`.
4. **Build the image.** GitHub → Actions → `release` → Run workflow → `action: plan`, **`with_cbt: true`**.
   The plan must list `cbt` among units to build and change nothing else you did not expect. Read it.
5. **Caddy decision** (data on the server, never in code): append
   `cbt.schoolkit.ng accept-live Exam app: static front end, reaches the public API only` to
   `deployments/caddy-route-decisions.conf`. Without it any release needing maintenance is refused.
6. **Settings on the server.** In `deploy.env` set `CBT_ENABLED=true` and `CBT_HOST=cbt.schoolkit.ng`.
   Create `cbt.env` from `CBT_ENV_FILE` the way `web.env` is made. Back up each file first
   (`cp -a deploy.env deploy.env.pre-cbt`).
7. **Caddy site.** Create `sites/cbt.caddy` **in place** (keep the inode; editor-replace breaks the bind
   mount check):
   ```
   cbt.schoolkit.ng {
   	import upstream cbt:3000
   }
   ```
   then `docker compose exec -T caddy caddy validate --config /etc/caddy/Caddyfile` and, only if valid,
   `… caddy reload`. Every other site must still answer (`curl -sI` api./app./portal./landing).
8. **Ship the image.** `release` → `action: deploy`, `with_cbt: true` (the manifest now carries `cbt`).
   Watch it to `COMPLETE`. Protected services (postgres, redis, ops-pinned) must be unchanged; the tool
   checks and fails otherwise.
9. **Acceptance.** `release-tools/release.sh status`; `monitor.sh`; `acceptance.sh <manifest> all`;
   `curl -sI https://cbt.schoolkit.ng` (200) and `https://cbt.schoolkit.ng/<slug>` renders
   "Exams on this computer". Open once on a lab-class PC, not only a phone. **Rung 2 reached.**
10. Re-run the baseline requalification the pipeline expects (`release.sh status` green, record the new
    manifest as the baseline). Subsequent routine releases keep `cbt` current automatically; set
    `with_cbt` back to off.

## 6. Load qualification — fictional tenant only

Needs a computer with Node 22 and this repo (`pnpm install && pnpm --filter @school-kit/types build`).
Preferably run from **outside** the server and, for the final run, from the school's own network.

```bash
# 1. A fictional school: "Candidate0001 Loadtest", invented questions. Prints slug + both codes.
#    Against production this needs DATABASE_URL on a trusted host AND --allow-remote; do it only after the
#    owner approves the isolated test tenant. Never reuse a real school.
pnpm --filter @school-kit/api cbt:load-seed -- --students 500 --questions 40 --versions 4 [--allow-remote]

# 2. Staged ramp. Stops at the first failing stage. --burst = every first sync and submit together.
pnpm cbt:load-test --api https://api.schoolkit.ng/api/v1 --slug <slug> --access <A> --unlock <U> \
  --stages 100,200,500 --minutes 1.5 --interval 30 \
  --probe https://api.schoolkit.ng/api/v1/health/db
pnpm cbt:load-test … --stages 500 --burst --minutes 0.25 --interval 15      # worst-second test

# 3. Accounting in the database (expected: submitted = Σ stage sizes; no duplicates per device)
select count(*) total, count(submitted_at) submitted, count(distinct (candidate_id, device_id)) uniq
  from cbt_attempts where sitting_id = '<sittingId>';

# 4. Clean up
pnpm --filter @school-kit/api cbt:load-seed -- --cleanup <slug>
```

**Stop immediately** (Ctrl-C, then investigate) if at any time: the probe p95 > 1,500 ms, host free
memory < 500 MB, load average > 2× vCPUs for a minute, or any non-200. **Pass** = every stage prints PASS:
no failures, `Accounted for: N of N`, download and sync p95 ≤ 1,500 ms, probe within limit, and the SQL
in step 3 matches. Capacity above what the host proves is *not* assumed: report the highest passing
stage as the verified ceiling. Per-address throttles default to 1,200 downloads and 3,000 syncs a minute
(`CBT_DOWNLOADS_PER_MINUTE`, `CBT_SYNCS_PER_MINUTE` in `api.env`); a `429` fails the run.

Flags (round 2): the seeder records provenance on every row it creates and `--cleanup <slug>` refuses a school it did not
create; against a remote database both seeding and cleanup also need `--allow-remote --confirm-remote <slug>`. The load test
samples a baseline of the ordinary API before the first download (`--baseline-seconds`), can make authenticated read-only school
requests during the run (`--login`, or env `CBT_PROBE_LOGIN`, for a *fictional* owner; `--ops`), runs several fictional schools at
once (`--school slug:access:unlock`, repeatable) and samples host load and free memory (`--sample-host`, run on the server).
**Evidence from the build sandbox (not the VPS, so not capacity):** 500 computers = 2 schools × 250, 6 min, 12 syncs each:
downloads p95 1,125 ms; 6,000 syncs p95 12 ms; API p95 23 ms idle / 16 ms under load; 500/500 accounted; host max load 1.12
on 4 cores, min free memory 12.8 GB. Repeat on the real host to set the ceiling.

**Rung 3 reached** when the production-like run (this host, through Caddy/Cloudflare) passes.

## 7. Lab dry run (physical; required before any real exam)

With the school's staff, on their computers, the fictional or a practice paper:

1. Day before: on every computer open `https://cbt.schoolkit.ng/<slug>`, download with the access code;
   each shows "Start this exam". Use the browsers the lab really has (note versions).
2. Unlock with the unlock code, sign students in by admission number; confirm "Is this you?".
3. On purpose, mid-exam: **pull a network cable** a few minutes then restore (answers keep saving, then
   "sent"); **switch a computer off at the wall**, power on, reopen, unlock, sign in → "Welcome back" with
   answers kept; **add extra time** on one; sign one student in on **two computers** (teacher chooses);
   let one timer expire (auto-submit); close the exam while one computer is offline, then reconnect
   (late answers kept, flagged "after close").
4. Teacher side: Progress shows everyone; Results: choose a computer, type theory marks, preview, save to
   gradebook; check the gradebook column and that re-saving does not duplicate.
5. Record: devices, browsers, uplink speed, every problem, screenshots. **Rung 4** only if nothing blocks.

## 8. Rollback

| Situation | Action | Data impact |
|---|---|---|
| Exam app misbehaves, nothing else wrong | `docker compose stop cbt` (profile service; never `down`). Optionally remove `sites/cbt.caddy` and reload Caddy. | None. Computers that already unlocked **keep sitting offline** and sync later |
| Whole activation to be undone, or a rollback / release to a manifest that carries **no** exam app while `CBT_ENABLED=true` | **`release.sh rollback` and `release.sh apply` REFUSE (exit 3, nothing changed)** and acceptance FAILS on such a manifest: a running exam app nothing pins is never accepted. Reverse the activation explicitly, in this order: `docker compose stop cbt` (never `down`), `CBT_ENABLED=false` (restore `deploy.env.pre-cbt`), delete `sites/cbt.caddy` + reload Caddy, delete the `accept-live` line, remove `CORS_ORIGIN_CBT` (recreate `api` only), DNS record last. Then `release.sh rollback` works as normal | Attempts already stored stay in the database |
| A **failed first activation release** (automatic rollback to a manifest with no exam app) | The tool returns the other services to the baseline and **stops** the exam app (stop only, never removed). Acceptance then fails until you reverse the activation as above; that is intended, never silent | Stored attempts untouched; unlocked computers keep sitting offline |
| A bad API release | `release.sh rollback` (local, images already on the server; refused after a breaking migration) | The two delivery routes are schema-stable; stored answers untouched |
| Exam-day API outage | Nothing to do for unlocked computers (offline). Do not point the exam app anywhere else mid-exam | Late sync later |

Never run `docker compose down`, `--remove-orphans`, a prune or a volume command, and never touch
PostgreSQL/Redis/Caddy containers: the release tool asserts they are unchanged and will fail the release.
Backups: the nightly dump and WAL archive already cover `cbt_*` tables; take a manual verified dump
(`monitor.sh` shows the last) immediately before each exam period.

## 9. Owner-only items and sign-off

- Approve: the production fictional test tenant and when load runs (affects a shared server).
- Approve: any added capacity (none is currently assumed or provisioned) or the §4 isolation change.
- Provide: the school and date for the §7 dry run; a lab PC for the evidence.
- Confirm the scope boundary: objective online, theory on paper, no proctoring (`docs/modules/cbt.md` D7).
- Sign: "Ready for real exams" after rungs 1–4, recorded in the evidence report with the commit, CI run,
  load numbers and dry-run notes.

## 10. Audit findings fixed in code (2026-12-06) — reproducible in `apps/api` and `apps/cbt` specs

| # | Defect found | Evidence | Fix |
|---|---|---|---|
| 1 | Every sync derived the PBKDF2 key itself **while holding one of the pool's 3 DB connections**; a lab's first syncs at unlock serialised | 500 cold first syncs p95 1,442 ms vs 14 ms warm | In-flight derivation cached (one derivation, rest wait) |
| 2 | Every download re-read and re-parsed ~200 kB JSONB | 500 downloads p95 1,917 ms (> gate) | Envelope cached per sitting+`packBuiltAt`; status still read every request so close/unpublish apply at once |
| 3 | Sync loaded the whole register (500 rows) per request | code | Query only the batch's students |
| 4 | A batch > 100 kB got **HTTP 500** (body parser error fell through the error filter) and the client resent the same oversize batch for ever | curl of 327 kB batch → 500 | Filter returns 413/400 and no longer pages Sentry; client cuts batches by size (64 kB) as well as count |
| 5 | "Save theory marks" ran one UPDATE per student in a 5 s transaction (input allows 2,000) | code | One `UPDATE … FROM unnest(…)` |
| 6 | Throttle 1,200 syncs/min per address left no headroom at 500 computers (1,000 steady + final-submit burst) | arithmetic | 1,200 downloads / 3,000 syncs per minute, env-overridable |
| 7 | `release.yml` could never build the first `cbt` image | `need_build` skips a unit the previous manifest lacks; workflow never passed `--with-cbt` | `with_cbt` input |
| 8 | Load test checked only HTTP status, one size, no isolation probe, no accounting | script | Staged ramp, burst, response outcomes, probe, accounting, stop-on-fail; seeder for 500 fictional students |

### Known limits, deliberately not changed (need an owner decision)

- `startedAt`, `submittedAt` and `extraMinutes` come from the student's machine; flags are advisory (D6).
  A student with developer tools can alter their own clock/extra time; the teacher sees `extraMinutes`
  in results. Server-side time enforcement would be a scope change.
- The unlock code is stored in plaintext in `cbt_sittings` (the server must derive the sync key). Access
  is `cbt.manage` + audited view; encrypting it at rest would need a key-management decision.
- A `REJECTED` snapshot (not on register / unknown answer) is never dropped silently any more (§11): the exam app
  keeps it on the computer, shows the invigilator, and offers save-a-copy and retry. The school still refuses it until
  the cause is fixed.
- Dev-box numbers are not production capacity. Only §6 on the real host sets the verified ceiling.

## 11. Round 2 additions (2026-12-06)

- **Rejected answers.** The exam app never shows "sent" over answers the school refused. State `REJECTED` keeps the
  copy in IndexedDB, shows a red alert on the finish screen and the invigilator panel with the reason, and offers
  *Save a copy* (a signed file, §12) and *Send again* after the cause is fixed (e.g. add the student to the register).
- **Extra time.** The results sheet now flags `EXTRA_TIME` and shows the minutes granted (earlier text that said extra time was
  not surfaced was wrong). Still a client-reported value, see Known limits.
- **Theory marks.** One transaction and one UPDATE, tested at the 2,000-row input cap with validation and audit.
- **First-time activation and routine releases.** `scripts/release-qualification` scenarios s38 (activate from a no-CBT release,
  with Caddy site, route decision and exam host answering 200), s39 (the configuration survives two routine releases and a
  rollback to the previous exam release) and s40 (a manifest without `cbt` while it is enabled: acceptance FAILS, apply and rollback are refused with nothing changed, and rollback works only after the §8 reversal; a failed first activation release stops, never removes, the exam app).
  These run on the real-stack workflow, not on a developer machine.
- **End-to-end lifecycle.** `e2e/tests/cbt-lifecycle.spec.ts`: two paper versions, wrong unlock code and admission number,
  offline, power-cut reload, two computers for one student, invigilator extra time, auto-submit on the clock, late sync,
  theory marks, gradebook preview and save twice (exactly one score per student), a second school refused everywhere, and no
  answer key in any delivered response or local store.

## 12. Recovering answers the school refused (round 3)

When a computer's answers were refused (red alert, reason shown), they are never lost: they stay on that computer. Order of
preference: fix the cause (e.g. a late addition to the register cannot be made after publish, so use the file), press **Send
again** if the cause is fixed, otherwise recover from the file.

1. **Save a copy** on the computer that holds the answers, while it still has the exam unlocked. The file is **signed** with the
   same key that signs every sync (derived from the unlock code), one file per ~40 kB, each with its own export id. A computer
   that has lost its key **refuses** to make a file (no unsigned fallback); the answers stay on it, so unlock the exam again
   with the code and save. The file holds opaque student and answer ids only, no names, but treat it as examination data: move
   it by the school's usual secure route, do not post it in a chat group, delete copies after import.
2. **Import** (staff with `cbt.manage`, signed in): `POST /api/v1/cbt/sittings/<sittingId>/recover-answers` with the file as the
   JSON body (`curl -H "Authorization: Bearer <session>" -H "Content-Type: application/json" --data @file.json …`).
   The reply lists, per student, `STORED`, `ALREADY_STORED` or `REJECTED` with the reason.
3. What the server checks, in order: the caller is live staff of this school and may manage this sitting (another school's
   sitting does not exist for them); the file is signed by a computer unlocked for **this** sitting (an edited file, a file from
   another exam and a file with no valid signature are refused, 401, and the refusal is audited); the signed payload names this
   sitting; then **every row** passes the same register and paper checks as a normal sync (a student not on this sitting's
   register, or an answer not on the paper, is refused row by row and nothing is invented).
4. **Duplicates and races.** Rows go through the same single-statement "highest seq wins" store as a normal sync, keyed by
   (student, computer). Importing a file twice, importing it while the computer syncs, or importing an older file after a newer
   one changes nothing (`ALREADY_STORED`). A submitted attempt stays final. Two computers for one student keep two attempts,
   as ever; choose between them on the results page.
5. **Audit.** Each import writes `cbt-sitting.recover-answers` (who, when, export id, computer id, counts) and each refusal
   `cbt-sitting.recover-answers-refused` (the reason only). No answer or name is written to the audit log.
6. There is no screen for the import yet (API only; the frontend contract is the request/response above).

Limits: a file is at most 90,000 characters and 100 attempts (the exam app splits larger exports itself). Recovery is for rows
the school refused; it cannot add a student to the register.
