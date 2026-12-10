import "fake-indexeddb/auto";

import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addExtraTime, choose, startAttempt, submit, type LocalAttempt } from "./attempt";
import { createDurableWriter, isCommitted } from "./durable-writer";
import { conflictsFor, getAttempt, resetStoreConnection, saveAttempt } from "./store";

// "Answered" and "Saved on this computer" may only describe what the store COMMITTED (docs/modules/cbt.md D6).

const t0 = new Date("2026-11-20T09:00:00.000Z");
const fresh = () => startAttempt("sit-1", "ada", "A", t0);
const deferred = () => {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

describe("durable writer", () => {
  it("advances `saved` only when a write commits", async () => {
    const save = vi.fn(async (_: LocalAttempt) => {});
    const w = createDurableWriter(save);
    const a1 = choose(fresh(), "i1", "o1");
    w.write(a1);
    const st = await w.flush();
    expect(st.saved).toBe(a1);
    expect(st.failed).toBe(false);
    expect(isCommitted(st, a1)).toBe(true);
  });

  it("a failed write never advances `saved`, reports failure, and a retry recovers", async () => {
    let broken = true;
    const w = createDurableWriter(async () => {
      if (broken) throw new Error("QuotaExceededError");
    });
    const a1 = choose(fresh(), "i1", "o1");
    w.write(a1);
    const st = await w.flush();
    expect(st.saved).toBeNull();
    expect(st.failed).toBe(true);
    expect(isCommitted(st, a1)).toBe(false);
    broken = false;
    const after = await w.retry();
    expect(after.failed).toBe(false);
    expect(after.saved).toBe(a1);
  });

  it("a later committed write supersedes an earlier failure (each copy holds the whole attempt)", async () => {
    let n = 0;
    const w = createDurableWriter(async () => {
      if (++n === 1) throw new Error("transient");
    });
    const a1 = choose(fresh(), "i1", "o1");
    const a2 = choose(a1, "i2", "o2");
    w.write(a1);
    w.write(a2);
    const st = await w.flush();
    expect(st.saved).toBe(a2);
    expect(st.failed).toBe(false);
  });

  it("a failure of a NEWER write is not hidden by an older commit", async () => {
    let n = 0;
    const w = createDurableWriter(async () => {
      if (++n === 2) throw new Error("disk full");
    });
    const a1 = choose(fresh(), "i1", "o1");
    const a2 = choose(a1, "i2", "o2");
    w.write(a1);
    w.write(a2);
    const st = await w.flush();
    expect(st.saved).toBe(a1);
    expect(st.failed).toBe(true);
    expect(isCommitted(st, a2)).toBe(false);
  });

  it("rapid answer changes reach the store in order and the last one wins, however slowly each write settles", async () => {
    const order: number[] = [];
    const gates = [deferred(), deferred(), deferred()];
    let i = 0;
    const w = createDurableWriter(async (a) => {
      const gate = gates[i++]!;
      await gate.promise;
      order.push(a.seq);
    });
    const a1 = choose(fresh(), "i1", "o1");
    const a2 = choose(a1, "i1", "o2");
    const a3 = choose(a2, "i1", "o3");
    w.write(a1);
    w.write(a2);
    w.write(a3);
    // settle the LATER gates first: the store still sees writes strictly in order
    gates[2]!.resolve();
    gates[1]!.resolve();
    expect(w.state().saved).toBeNull();
    expect(w.state().pending).toBe(3);
    gates[0]!.resolve();
    const st = await w.flush();
    expect(order).toEqual([a1.seq, a2.seq, a3.seq]);
    expect(st.saved).toBe(a3);
    expect(st.pending).toBe(0);
  });

  it("submission waits for pending writes and is not confirmed until the SUBMITTED copy committed", async () => {
    const gate = deferred();
    const w = createDurableWriter(async (a) => {
      if (a.submittedAt) await gate.promise;
    });
    const a1 = choose(fresh(), "i1", "o1");
    const done = submit(a1, t0);
    w.write(a1);
    w.write(done);
    let settled = false;
    const flushed = w.flush().then((s) => ((settled = true), s));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(isCommitted(w.state(), done)).toBe(false); // the answer copy is stored; the submitted one is not
    gate.resolve();
    const st = await flushed;
    expect(isCommitted(st, done)).toBe(true);
  });

  it("an unsaved submission is never reported committed", async () => {
    const w = createDurableWriter(async (a) => {
      if (a.submittedAt) throw new Error("aborted");
    });
    const a1 = choose(fresh(), "i1", "o1");
    const done = submit(a1, t0);
    w.write(a1);
    w.write(done);
    let st = await w.flush();
    st = await w.retry();
    expect(isCommitted(st, done)).toBe(false);
    expect(st.failed).toBe(true);
  });

  it("reports changes so the screen can show Saving… and a failure", async () => {
    const seen: string[] = [];
    const w = createDurableWriter(
      async () => {
        throw new Error("x");
      },
      (s) => seen.push(`${s.pending}:${s.failed}`),
    );
    w.write(fresh());
    await w.flush();
    expect(seen).toEqual(["1:false", "0:true"]);
  });
});

describe("the attempt store: committed or failed", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    resetStoreConnection();
  });
  afterEach(() => vi.restoreAllMocks());

  it("a transaction that ABORTS after the put was accepted is a failed save, and the earlier copy survives", async () => {
    const a1 = choose(fresh(), "i1", "o1");
    await saveAttempt(a1);
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const req = put.apply(this, args); // the request is accepted…
      this.transaction.abort(); // …and the transaction does not commit
      return req;
    });
    await expect(saveAttempt(choose(a1, "i2", "o2"))).rejects.toBeTruthy();
    vi.restoreAllMocks();
    resetStoreConnection(); // a reload
    expect(await getAttempt(a1.key)).toEqual(a1);
  });

  it("through the writer: an aborted write leaves `saved` behind and a retry after recovery commits", async () => {
    const a1 = choose(fresh(), "i1", "o1");
    const w = createDurableWriter(saveAttempt);
    w.write(a1);
    await w.flush();
    const a2 = choose(a1, "i2", "o2");
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const req = put.apply(this, args);
      this.transaction.abort();
      return req;
    });
    w.write(a2);
    let st = await w.flush();
    expect(st.saved).toBe(a1);
    expect(st.failed).toBe(true);
    spy.mockRestore();
    st = await w.retry();
    expect(st.saved).toBe(a2);
    resetStoreConnection();
    expect(await getAttempt(a2.key)).toEqual(a2);
  });

  it("an older copy cannot overwrite a newer one, and a submitted attempt is never reopened", async () => {
    const a1 = choose(fresh(), "i1", "o1");
    const a2 = choose(a1, "i2", "o2");
    await saveAttempt(a2);
    await saveAttempt(a1); // late arrival of an older copy
    expect((await getAttempt(a1.key))?.seq).toBe(a2.seq);
    const done = submit(a2, t0);
    await saveAttempt(done);
    await saveAttempt(addExtraTime({ ...a2, seq: done.seq + 5 }, 5)); // a newer seq, but not submitted
    expect((await getAttempt(a1.key))?.submittedAt).not.toBeNull();
  });

  it("rejects competing equal sequences and a later write based on the losing tab", async () => {
    const base = fresh();
    await expect(saveAttempt(base, null)).resolves.toBe("committed");
    const first = choose(base, "i1", "o1");
    const second = choose(base, "i1", "o2");
    await expect(saveAttempt(first, base)).resolves.toBe("committed");
    await expect(saveAttempt(second, base)).resolves.toBe("conflict");
    await expect(saveAttempt(base)).resolves.toBe("ignored");
    const writer = createDurableWriter(saveAttempt, undefined, base);
    writer.write(second);
    writer.write(choose(second, "i2", "o2"));
    expect(await writer.flush()).toMatchObject({ failed: true, failure: "conflict", saved: base });
    expect(await writer.retry()).toMatchObject({ failure: "conflict", pending: 0 });
    resetStoreConnection();
    expect(await getAttempt(base.key)).toEqual(first);
    const copies = await conflictsFor(base.sittingId);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.attempt).toEqual(choose(second, "i2", "o2"));
    expect(await conflictsFor("another-sitting")).toEqual([]);
  });

  it("distinguishes competing final snapshots at the same sequence", async () => {
    const base = fresh();
    const first = submit(choose(base, "i1", "o1"), t0);
    const second = submit(choose(base, "i1", "o2"), t0);
    await expect(saveAttempt(first)).resolves.toBe("committed");
    await expect(saveAttempt(second)).resolves.toBe("conflict");
    await expect(saveAttempt(first)).resolves.toBe("committed");
    expect(await getAttempt(base.key)).toEqual(first);
  });

  it("reload recovery: what was committed before the power cut is what the next sign-in resumes from", async () => {
    const w = createDurableWriter(saveAttempt);
    let a = fresh();
    for (const [item, opt] of [["i1", "o1"], ["i2", "o2"], ["i3", "o3"]] as const) {
      a = choose(a, item, opt);
      w.write(a);
    }
    await w.flush();
    resetStoreConnection(); // the page is gone; the browser's storage is not
    const back = await getAttempt(a.key);
    expect(back?.answers).toEqual({ i1: "o1", i2: "o2", i3: "o3" });
    expect(back?.seq).toBe(a.seq);
  });
});
