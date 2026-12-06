#!/usr/bin/env node
// Online exams — the exam-day load test (docs/modules/cbt.md D10;
// docs/runbooks/cbt-go-live.md). The go-live gate: before any school's first
// live exam, this must pass against the exam service at the target number of
// computers.
//
// It plays a whole lab at once, exactly as the exam app does (the same
// `@school-kit/types` crypto the browser uses):
//   1. every computer downloads the pack at the same moment;
//   2. each one signs in a student (cycling through the register) and sends
//      a growing snapshot of answers every --interval seconds, for --minutes;
//   3. each one finishes with a submitted snapshot.
// Then it reports latency (p50 / p95 / max) and every non-200, and exits 1 if
// the thresholds are missed.
//
// It WRITES real attempts to the sitting it is pointed at. Point it only at a
// sitting in a school made for the test, and delete that school afterwards
// (the runbook has the steps).
//
// Usage (from the repo root, after `pnpm --filter @school-kit/types build`):
//   node apps/cbt/scripts/load-test.mjs \
//     --api https://school-kit-cbt.fly.dev/api/v1 \
//     --slug load-test-school --access ABC234 --unlock ABCD-EFGH-JKMN \
//     --machines 200 --minutes 5 --interval 30
//
// Staged ramp, burst start and a probe of the normal API (issue #590):
//   node apps/cbt/scripts/load-test.mjs ... --stages 100,200,500 --burst \
//     --probe https://api.schoolkit.ng/api/v1/health
//   --stages   run each size in turn (each on its own device ids) and STOP at
//              the first stage that fails, so a saturated server is not pushed on;
//   --burst    every computer's first sync and its final submit land together
//              (the moment an invigilator says "start", and the moment the timer
//              ends), instead of spread over --interval;
//   --probe    GET this URL once a second and report its p95, so the effect on
//              ordinary school traffic is measured, not guessed (fails above
//              --probe-p95-ms, default 1500). Monitoring STARTS BEFORE the first
//              download (an idle baseline of --baseline-seconds, default 10) and
//              runs to the end, so the burst is compared with the quiet before it.
//   --login    email:password of a FICTIONAL school owner (or env CBT_PROBE_LOGIN, so
//              the password is not in argv): the probe then makes authenticated
//              READ-ONLY school requests, rotating through --ops (default
//              /academic-years,/students?limit=20,/schools/me, relative to --probe-base,
//              default --api). Without --login it only calls the URL given to --probe.
//   --school   slug:access:unlock, repeatable: several fictional schools sit AT THE SAME
//              TIME, each with --machines/--stages computers (total load = size × schools).
//   --sample-host   read this machine's load and free memory every 2 s (run the test ON the
//              server, or sample there separately); fails if load1 exceeds 2× the cores or
//              free memory drops under --min-mem-mb (default 500).
// Every sync RESPONSE is checked, not just its status: a REJECTED or missing
// outcome counts as a failure, and the run ends by accounting for every
// computer's final submitted snapshot.
//
// Every computer in a lab reaches the service from ONE address (the school's
// router), and so does this script: it measures the per-address throttle as a
// real lab meets it.

import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { CBT_SIGNATURE_HEADER, deriveSyncKey, openPackInBrowser, signSyncBody } from "@school-kit/types";

const { values: args } = parseArgs({
  options: {
    api: { type: "string", default: "http://localhost:4000/api/v1" },
    slug: { type: "string" },
    access: { type: "string" },
    unlock: { type: "string" },
    school: { type: "string", multiple: true },
    machines: { type: "string", default: "200" },
    stages: { type: "string" },
    burst: { type: "boolean", default: false },
    probe: { type: "string" },
    "probe-base": { type: "string" },
    "probe-p95-ms": { type: "string", default: "1500" },
    login: { type: "string" },
    ops: { type: "string", default: "/academic-years,/students?limit=20,/schools/me" },
    "baseline-seconds": { type: "string", default: "10" },
    "sample-host": { type: "boolean", default: false },
    "min-mem-mb": { type: "string", default: "500" },
    minutes: { type: "string", default: "5" },
    interval: { type: "string", default: "30" },
    "p95-ms": { type: "string", default: "1500" },
  },
});

const SCHOOLS = (args.school ?? []).map((spec) => {
  const [slug, access, unlock] = spec.split(":");
  return { slug, access, unlock };
});
if (SCHOOLS.length === 0 && args.slug && args.access && args.unlock) SCHOOLS.push({ slug: args.slug, access: args.access, unlock: args.unlock });
if (SCHOOLS.length === 0 || SCHOOLS.some((s) => !s.slug || !s.access || !s.unlock)) {
  console.error("Needs --slug, --access and --unlock, or one or more --school slug:access:unlock (from the invigilator sheets). See the header of this file.");
  process.exit(2);
}
const API = args.api.replace(/\/$/, "");
const PROBE_BASE = (args["probe-base"] ?? args.api).replace(/\/$/, "");
const STAGES = (args.stages ?? args.machines).split(",").map((n) => Number(n.trim()));
if (STAGES.some((n) => !Number.isInteger(n) || n < 1)) {
  console.error("--machines / --stages must be whole numbers.");
  process.exit(2);
}
const ROUNDS = Math.max(1, Math.round((Number(args.minutes) * 60) / Number(args.interval)));
const INTERVAL_MS = Number(args.interval) * 1000;
const P95_LIMIT = Number(args["p95-ms"]);
const PROBE_LIMIT = Number(args["probe-p95-ms"]);
const LOGIN = args.login ?? process.env.CBT_PROBE_LOGIN;
const BASELINE_MS = Number(args["baseline-seconds"]) * 1000;
const MIN_MEM_MB = Number(args["min-mem-mb"]);

let timings;
let failures;
let finals; // computers whose final submitted snapshot the server confirmed
let host;
const reset = () => {
  timings = { download: [], sync: [], probe: [], baseline: [] };
  failures = new Map(); // "sync 429" → count
  finals = 0;
  host = { maxLoad1: 0, minMemMb: Infinity, samples: 0 };
};
reset();
const fail = (key) => failures.set(key, (failures.get(key) ?? 0) + 1);

async function timed(kind, fn) {
  const t0 = performance.now();
  let status = 0;
  try {
    const res = await fn();
    status = res.status;
    if (!res.ok) throw new Error(String(status));
    return await res.json();
  } catch (e) {
    fail(`${kind} ${status || e.message}`);
    return null;
  } finally {
    timings[kind].push(performance.now() - t0);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(list, p) {
  if (list.length === 0) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function login() {
  const [email, ...rest] = LOGIN.split(":");
  const res = await fetch(`${PROBE_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: rest.join(":") }),
  });
  const body = await res.json().catch(() => null);
  const token = body?.token ?? body?.sessionToken ?? body?.data?.token;
  if (!res.ok || !token) throw new Error(`Probe login failed (${res.status}). Use a fictional school owner's email:password.`);
  return token;
}

/** This machine's load and free memory (Linux), every 2 s. */
function startHostSampler() {
  if (!args["sample-host"]) return () => {};
  const timer = setInterval(async () => {
    try {
      const { readFile } = await import("node:fs/promises");
      const { cpus } = await import("node:os");
      const load1 = Number((await readFile("/proc/loadavg", "utf8")).split(" ")[0]);
      const mem = (await readFile("/proc/meminfo", "utf8")).match(/MemAvailable:\s+(\d+) kB/);
      host.maxLoad1 = Math.max(host.maxLoad1, load1);
      if (mem) host.minMemMb = Math.min(host.minMemMb, Math.round(Number(mem[1]) / 1024));
      host.cores = cpus().length;
      host.samples += 1;
    } catch {
      /* not Linux: reported as "no samples" */
    }
  }, 2000);
  return () => clearInterval(timer);
}

/**
 * Normal-API monitoring: starts BEFORE any download, runs an idle baseline, then
 * keeps going to the end. Each tick is one request: the plain --probe URL, or an
 * authenticated read-only school request when --login is given.
 */
async function startProbe() {
  if (!args.probe && !LOGIN) return { baseline: async () => {}, stop: async () => {} };
  const token = LOGIN ? await login() : null;
  const ops = LOGIN ? args.ops.split(",").map((o) => o.trim()).filter(Boolean) : [args.probe];
  let stop = false;
  let kind = "baseline";
  let i = 0;
  const loop = (async () => {
    while (!stop) {
      const op = ops[i++ % ops.length];
      const url = LOGIN ? `${PROBE_BASE}${op}` : op;
      await timed(kind, () => fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined));
      await sleep(1000);
    }
  })();
  return {
    baseline: async () => {
      await sleep(BASELINE_MS);
      kind = "probe";
    },
    stop: async () => {
      stop = true;
      await loop;
    },
  };
}

async function openSchool(school) {
  const packUrl = `${API}/cbt-delivery/${encodeURIComponent(school.slug)}/packs/${encodeURIComponent(school.access)}`;
  return { school, packUrl };
}

async function runStage(machines, stageNo) {
  const total = machines * SCHOOLS.length;
  console.info(
    `\n── Stage ${stageNo + 1}: ${machines} computers × ${SCHOOLS.length} school${SCHOOLS.length === 1 ? "" : "s"} = ${total} · ${ROUNDS} syncs each, every ${args.interval}s${args.burst ? " · burst" : ""}`,
  );

  // Monitoring first, so the burst is compared with the quiet before it.
  const stopHost = startHostSampler();
  const probe = await startProbe();
  await probe.baseline();

  const schools = await Promise.all(SCHOOLS.map(openSchool));
  // ---- 1. Every computer of every school downloads at once -----------------
  const downloaded = await Promise.all(
    schools.map(async ({ school, packUrl }) => ({
      school,
      downloads: await Promise.all(Array.from({ length: machines }, () => timed("download", () => fetch(packUrl)))),
    })),
  );

  const runs = [];
  for (const { school, downloads } of downloaded) {
    const envelope = downloads.find(Boolean)?.envelope;
    if (!envelope) {
      console.error(`No computer could download the pack for ${school.slug}. Check --api, the slug and the access code.`);
      await probe.stop();
      stopHost();
      return false;
    }
    // One unlock per school: every machine derives the same keys, and PBKDF2 at
    // 210,000 rounds per simulated machine would load THIS computer, not the service.
    const payload = await openPackInBrowser(envelope, school.unlock);
    const key = await deriveSyncKey(school.unlock, envelope.sittingId, envelope.kdf.iterations);
    const syncUrl = `${API}/cbt-delivery/${encodeURIComponent(school.slug)}/sittings/${envelope.sittingId}/answers`;
    console.info(`Opened ${school.slug} "${envelope.title}": ${payload.candidates.length} students, ${payload.questionCount} questions.`);
    if (machines > payload.candidates.length) console.info(`  note: ${machines} computers share ${payload.candidates.length} students; extra computers sit as a second device.`);
    runs.push({ payload, key, syncUrl });
  }

  // ---- 2–3. Each computer sits one student --------------------------------
  const startedAt = new Date().toISOString();
  const wave = (ms) => (args.burst ? 0 : Math.random() * ms); // computers do not tick together
  async function machine({ payload, key, syncUrl }, i) {
    const candidate = payload.candidates[i % payload.candidates.length];
    const questions = (payload.versions[candidate.version] ?? []).flatMap((s) => s.questions);
    const deviceId = randomUUID();
    const answers = {};
    await sleep(wave(INTERVAL_MS));
    for (let round = 1; round <= ROUNDS; round += 1) {
      const upTo = Math.ceil((questions.length * round) / ROUNDS);
      for (const q of questions.slice(0, upTo)) answers[q.itemId] ??= q.options[Math.floor(Math.random() * q.options.length)].id;
      const last = round === ROUNDS;
      const body = JSON.stringify({
        deviceId,
        attempts: [
          {
            studentId: candidate.studentId,
            seq: round + 1,
            startedAt,
            submittedAt: last ? new Date().toISOString() : null,
            extraMinutes: 0,
            focusLosses: 0,
            answers,
          },
        ],
      });
      const signature = await signSyncBody(key, body);
      const result = await timed("sync", () =>
        fetch(syncUrl, { method: "POST", headers: { "Content-Type": "application/json", [CBT_SIGNATURE_HEADER]: signature }, body }),
      );
      const outcome = result?.results?.[0];
      if (result) {
        if (!outcome) fail("sync no-outcome");
        else if (outcome.outcome === "REJECTED") fail(`sync REJECTED:${outcome.reason}`);
        else if (last) finals += 1;
      }
      if (!last) await sleep(INTERVAL_MS);
    }
  }
  await Promise.all(runs.flatMap((run) => Array.from({ length: machines }, (_, i) => machine(run, i))));
  await probe.stop();
  stopHost();

  return report(total);
}

function report(machines) {
  const line = (kind, label = kind) => {
    const t = timings[kind];
    return `${label.padEnd(9)} ${String(t.length).padStart(6)} requests · p50 ${percentile(t, 50).toFixed(0)} ms · p95 ${percentile(t, 95).toFixed(0)} ms · max ${Math.max(0, ...t).toFixed(0)} ms`;
  };
  const hasProbe = timings.probe.length > 0;
  console.info("\n" + line("download") + "\n" + line("sync") + (hasProbe ? "\n" + line("baseline", "idle API") + "\n" + line("probe", "API under") : ""));
  const failed = [...failures.values()].reduce((a, b) => a + b, 0);
  for (const [k, n] of failures) console.info(`  FAILED ${k}: ${n}`);
  console.info(`Accounted for: ${finals} of ${machines} computers' final submitted snapshots confirmed by the server.`);

  const p95 = Math.max(percentile(timings.download, 95), percentile(timings.sync, 95));
  const probeP95 = percentile(timings.probe, 95);
  const baseP95 = percentile(timings.baseline, 95);
  const probeOk = !hasProbe || probeP95 <= PROBE_LIMIT;
  if (hasProbe && baseP95 > 0 && probeP95 > 3 * baseP95 && probeP95 > 100) {
    console.info(`  WARNING: normal-API p95 rose ${(probeP95 / baseP95).toFixed(1)}× over the idle baseline (${baseP95.toFixed(0)} → ${probeP95.toFixed(0)} ms): the isolation trigger in the runbook (§4).`);
  }
  let hostOk = true;
  if (args["sample-host"]) {
    if (host.samples === 0) console.info("  host sampling: no samples (not Linux?)");
    else {
      console.info(`  host: max load1 ${host.maxLoad1.toFixed(2)} (${host.cores} cores) · min free memory ${host.minMemMb} MB · ${host.samples} samples`);
      hostOk = host.maxLoad1 <= 2 * host.cores && host.minMemMb >= MIN_MEM_MB;
    }
  }
  const ok = failed === 0 && p95 <= P95_LIMIT && finals === machines && probeOk && hostOk;
  const why = [];
  if (failed) why.push(`${failed} failed requests`);
  if (p95 > P95_LIMIT) why.push(`p95 ${p95.toFixed(0)} ms (limit ${P95_LIMIT} ms)`);
  if (finals !== machines) why.push(`${machines - finals} computers' final snapshot not confirmed`);
  if (!probeOk) why.push(`normal-API p95 ${probeP95.toFixed(0)} ms (limit ${PROBE_LIMIT} ms)`);
  if (!hostOk) why.push(`host saturated (load1 ${host.maxLoad1.toFixed(2)}, min free ${host.minMemMb} MB)`);
  console.info(ok ? `PASS — no failures, p95 ${p95.toFixed(0)} ms ≤ ${P95_LIMIT} ms${hasProbe ? `, normal-API p95 ${probeP95.toFixed(0)} ms` : ""}` : `FAIL — ${why.join("; ")}`);
  return ok;
}

async function main() {
  console.info(`Exam service ${API} · ${SCHOOLS.length} school${SCHOOLS.length === 1 ? "" : "s"} · stages ${STAGES.join(" → ")}`);
  for (const [i, machines] of STAGES.entries()) {
    reset();
    if (!(await runStage(machines, i))) {
      if (i < STAGES.length - 1) console.error(`Stopped: stage ${i + 1} failed, so the larger stages were NOT run.`);
      process.exit(1);
    }
  }
  console.info(`\nALL STAGES PASSED (${STAGES.join(" → ")})`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
