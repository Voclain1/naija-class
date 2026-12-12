import "fake-indexeddb/auto";

import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CBT_SIGNATURE_HEADER, deriveSyncKey, signSyncBody, type CbtSyncBatch } from "@school-kit/types";

import { choose, startAttempt } from "./attempt";
import { resetStoreConnection, saveAttempt, saveSyncKey } from "./store";
import { clearRejection } from "./store";
import { batchesOf, describeSync, NoSigningKeyError, rejectedAnswersFiles, retryRejected, syncSitting } from "./sync";

// The machine's side of answer sync, on fake-indexeddb with fetch stubbed:
// only unconfirmed copies are sent, they are signed over the exact body, a
// failure keeps them for next time, and a rejected one is not retried.

const t0 = new Date("2026-11-20T09:00:00.000Z");
let sent: CbtSyncBatch[] = [];

function serverThat(respond: (batch: CbtSyncBatch) => { status: number; body: unknown }) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    const batch = JSON.parse(init.body as string) as CbtSyncBatch;
    sent.push(batch);
    const { status, body } = respond(batch);
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
}

const storeAll = (batch: CbtSyncBatch) => ({
  status: 200,
  body: { results: batch.attempts.map((a) => ({ studentId: a.studentId, seq: a.seq, outcome: "STORED", reason: null })) },
});

const clearRejectionFor = (sittingId: string) => clearRejection(`${sittingId}:ghost`);

describe("syncSitting", () => {
  let key: Awaited<ReturnType<typeof deriveSyncKey>>;

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    resetStoreConnection();
    sent = [];
    key = await deriveSyncKey("ABCD-EFGH-JKMN", "sit-1", 1_000);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("sends only what the server has not confirmed, signed over the exact body", async () => {
    const ada = choose(startAttempt("sit-1", "ada", "A", t0), "i1", "o1");
    await saveAttempt(ada);
    await saveAttempt(startAttempt("sit-1", "bayo", "B", t0));
    await saveAttempt(startAttempt("sit-2", "other", "A", t0)); // another sitting — not this batch
    const fetchMock = serverThat(storeAll);
    vi.stubGlobal("fetch", fetchMock);

    expect(await syncSitting("school", "sit-1", key)).toEqual({ kind: "SENT", pending: 0 });
    expect(sent[0]!.attempts.map((a) => [a.studentId, a.seq]).sort()).toEqual([["ada", 2], ["bayo", 1]]);
    const init = fetchMock.mock.calls[0]![1];
    const headers = init.headers as Record<string, string>;
    expect(headers[CBT_SIGNATURE_HEADER]).toBe(await signSyncBody(key, init.body as string));
    expect(fetchMock.mock.calls[0]![0]).toMatch(/\/cbt-delivery\/school\/sittings\/sit-1\/answers$/);

    // Nothing new → nothing sent. A new answer → only that student.
    expect(await syncSitting("school", "sit-1", key)).toEqual({ kind: "SENT", pending: 0 });
    expect(sent).toHaveLength(1);
    await saveAttempt(choose(ada, "i2", "o3"));
    await syncSitting("school", "sit-1", key);
    expect(sent[1]!.attempts.map((a) => [a.studentId, a.seq])).toEqual([["ada", 3]]);
  });

  it("offline: keeps everything and says so; then sends once the internet is back", async () => {
    await saveAttempt(startAttempt("sit-1", "ada", "A", t0));
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    const state = await syncSitting("school", "sit-1", key);
    expect(state).toMatchObject({ kind: "PENDING", pending: 1, reason: "OFFLINE" });
    expect(describeSync(state)).toBe("1 student's answers saved on this computer — will send when the internet is back");

    vi.stubGlobal("fetch", serverThat(storeAll));
    expect(await syncSitting("school", "sit-1", key)).toEqual({ kind: "SENT", pending: 0 });
  });

  it("a rejected attempt is never reported as sent, is kept, is not resent by itself, and can be retried or saved", async () => {
    const ghost = choose(startAttempt("sit-1", "ghost", "A", t0), "i1", "o1");
    await saveAttempt(ghost);
    vi.stubGlobal(
      "fetch",
      serverThat((b) => ({ status: 200, body: { results: b.attempts.map((a) => ({ studentId: a.studentId, seq: a.seq, outcome: "REJECTED", reason: "NOT_ON_REGISTER" })) } })),
    );
    // The old behaviour was { kind: "SENT" } here — "All answers sent" over answers the school refused.
    const state = await syncSitting("school", "sit-1", key);
    expect(state).toEqual({ kind: "REJECTED", pending: 0, rejected: 1, reasons: ["NOT_ON_REGISTER"] });
    expect(describeSync(state)).toMatch(/NOT accepted.*not on this exam's register.*safe on this computer/);
    expect(await syncSitting("school", "sit-1", key)).toMatchObject({ kind: "REJECTED" });
    expect(sent).toHaveLength(1); // not resent by itself

    // The answers are untouched, and a copy can be saved for the school.
    await saveSyncKey("sit-1", key);
    const files = await rejectedAnswersFiles("sit-1");
    expect(files).toHaveLength(1);
    const file = JSON.parse(files[0]!);
    expect(file.kind).toBe("school-kit-cbt-rejected-answers/2");
    // signed over the exact payload string, with the key that signs a sync
    expect(file.signature).toBe(await signSyncBody(key, file.payload));
    const payload = JSON.parse(file.payload);
    expect(payload.attempts).toHaveLength(1);
    expect(payload.attempts[0]).toMatchObject({ studentId: "ghost", reason: "NOT_ON_REGISTER", answers: { i1: "o1" } });
    // saving again (a repeat, or after a reload) is the same answers under a fresh export id; nothing is consumed
    resetStoreConnection(); // a browser reload: the connection is gone, the stored answers and key are not
    const again = JSON.parse((await rejectedAnswersFiles("sit-1"))[0]!);
    expect(JSON.parse(again.payload).attempts).toEqual(payload.attempts);
    expect(JSON.parse(again.payload).exportId).not.toBe(payload.exportId);
    expect(JSON.parse(again.payload).deviceId).toBe(payload.deviceId);

    // The invigilator fixes the cause and sends again: it goes, and this time the school takes it.
    expect(await retryRejected("sit-1")).toBe(1);
    vi.stubGlobal("fetch", serverThat(storeAll));
    expect(await syncSitting("school", "sit-1", key)).toEqual({ kind: "SENT", pending: 0 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.attempts[0]!.answers).toEqual({ i1: "o1" });
  });

  it("export without the unlock key refuses (never an unsigned file) and loses nothing; many answers split into signed parts", async () => {
    await saveAttempt(choose(startAttempt("sit-1", "ghost", "A", t0), "i1", "o1"));
    vi.stubGlobal(
      "fetch",
      serverThat((b) => ({ status: 200, body: { results: b.attempts.map((a) => ({ studentId: a.studentId, seq: a.seq, outcome: "REJECTED", reason: "UNKNOWN_ANSWER" })) } })),
    );
    await syncSitting("school", "sit-1", key);
    await expect(rejectedAnswersFiles("sit-1")).rejects.toBeInstanceOf(NoSigningKeyError);
    expect(await retryRejected("sit-1")).toBe(1); // still there, still retryable
    // many students: parts stay under the request limit, each signed and with its own export id
    await saveSyncKey("sit-1", key);
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`item-${i}`, `opt-${i}`]));
    for (let i = 0; i < 30; i++) {
      await saveAttempt({ ...startAttempt("sit-1", `kid-${i}`, "A", t0), answers: many(300) });
    }
    vi.stubGlobal(
      "fetch",
      serverThat((b) => ({ status: 200, body: { results: b.attempts.map((a) => ({ studentId: a.studentId, seq: a.seq, outcome: "REJECTED", reason: "UNKNOWN_ANSWER" })) } })),
    );
    await syncSitting("school", "sit-1", key);
    const parts = await rejectedAnswersFiles("sit-1");
    expect(parts.length).toBeGreaterThan(1);
    const ids = new Set<string>();
    let total = 0;
    for (const part of parts) {
      const f = JSON.parse(part);
      expect(f.payload.length).toBeLessThan(90_000);
      expect(f.signature).toBe(await signSyncBody(key, f.payload));
      const p = JSON.parse(f.payload);
      ids.add(p.exportId);
      total += p.attempts.length;
    }
    expect(ids.size).toBe(parts.length);
    expect(total).toBe(31);
  });

  it("a refused batch is kept with the server's reason, and a rejection outranks other pending answers", async () => {
    await saveAttempt(startAttempt("sit-1", "ghost", "A", t0));
    vi.stubGlobal(
      "fetch",
      serverThat((b) => ({ status: 200, body: { results: b.attempts.map((a) => ({ studentId: a.studentId, seq: a.seq, outcome: "REJECTED", reason: "UNKNOWN_ANSWER" })) } })),
    );
    await syncSitting("school", "sit-1", key);
    await saveAttempt(startAttempt("sit-1", "ada", "A", t0));
    vi.stubGlobal("fetch", serverThat(() => ({ status: 401, body: { error: { code: "CBT_BAD_SIGNATURE", message: "Not unlocked." } } })));
    expect(await syncSitting("school", "sit-1", key)).toMatchObject({ kind: "REJECTED", pending: 1, rejected: 1 });
    // Without a refusal on record, the same failure is just pending.
    await clearRejectionFor("sit-1");
    expect(await syncSitting("school", "sit-1", key)).toMatchObject({ kind: "PENDING", pending: 2, reason: "ERROR", message: "Not unlocked." });
  });

  it("after a restart it signs with the key it kept, and without one it waits for the unlock code", async () => {
    await saveAttempt(startAttempt("sit-1", "ada", "A", t0));
    vi.stubGlobal("fetch", serverThat(storeAll));
    expect(await syncSitting("school", "sit-1")).toMatchObject({ kind: "PENDING", reason: "NO_KEY" });
    expect(sent).toHaveLength(0);
    await saveSyncKey("sit-1", key);
    expect(await syncSitting("school", "sit-1")).toEqual({ kind: "SENT", pending: 0 });
  });
});

describe("isUnlockCode", () => {
  it("accepts the code the key came from, typed loosely, and nothing else", async () => {
    const { isUnlockCode } = await import("./invigilator");
    const key = await deriveSyncKey("ABCD-EFGH-JKMN", "sit-1", 1_000);
    expect(await isUnlockCode("abcd efgh jkmn", "sit-1", 1_000, key)).toBe(true);
    expect(await isUnlockCode("ABCD-EFGH-JKMP", "sit-1", 1_000, key)).toBe(false);
  });
});

describe("deviceId", () => {
  it("is one id per machine, even when asked for twice at once", async () => {
    globalThis.indexedDB = new IDBFactory();
    resetStoreConnection();
    const { deviceId } = await import("./store");
    const [a, b] = await Promise.all([deviceId(), deviceId()]);
    expect(a).toBe(b);
    resetStoreConnection(); // a fresh page load on the same machine
    expect(await deviceId()).toBe(a);
  });
});

describe("batchesOf", () => {
  const uuid = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const attempt = (n: number) => ({ answers: Object.fromEntries(Array.from({ length: n }, (_, i) => [uuid(i), uuid(i + 1000)])) });
  const EXPRESS_JSON_LIMIT = 100 * 1024;

  it("keeps every request under the API's body limit, however many unsent attempts a machine holds", () => {
    // 40 saved attempts of a 100-question paper is ~310 kB in one request,
    // which Express (100 kB default) refuses on every try.
    const all = Array.from({ length: 40 }, () => attempt(100));
    const batches = batchesOf(all);
    expect(batches.length).toBeGreaterThan(1);
    for (const b of batches) {
      const body = JSON.stringify({
        deviceId: uuid(1),
        attempts: b.map((a) => ({ studentId: uuid(2), seq: 1, startedAt: t0.toISOString(), submittedAt: null, extraMinutes: 0, focusLosses: 0, ...a })),
      });
      expect(body.length).toBeLessThan(EXPRESS_JSON_LIMIT);
    }
    expect(batches.flat()).toHaveLength(40); // nothing dropped
  });

  it("still honours the count cap and sends one over-large attempt alone", () => {
    expect(batchesOf(Array.from({ length: 5 }, () => attempt(1)), 2).map((b) => b.length)).toEqual([2, 2, 1]);
    expect(batchesOf([attempt(2000), attempt(1)]).map((b) => b.length)).toEqual([1, 1]);
  });
});
