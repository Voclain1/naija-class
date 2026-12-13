import { describe, expect, it } from "vitest";

import {
  applyAcks,
  applyRetention,
  buildSyncPayload,
  createQueue,
  enqueue,
  nextBatch,
  provisionalLabel,
  quarantineOnScopeMismatch,
  QueueRefusalError,
  type QueueState,
} from "./offline-queue";

// Fictional fixtures only.
const WALL0 = Date.parse("2026-12-14T06:30:00.000Z");
const MONO0 = 1_000_000;

function freshQueue(): QueueState {
  return createQueue({
    scope: { tenantId: "school-1", operatorId: "user-1", deviceId: "device-1", stationId: "station-1" },
    grant: {
      id: "grant-1",
      stationId: "station-1",
      direction: "BOTH",
      startsAt: new Date(WALL0).toISOString(),
      expiresAt: new Date(WALL0 + 8 * 60 * 60 * 1000).toISOString(),
      provisional: true,
    },
    monoNowMs: MONO0,
    wallNowMs: WALL0,
  });
}

function queued(state: QueueState, id: string, offsetMs = 60_000): QueueState {
  return enqueue(
    state,
    { id, direction: "IN", credential: `fictional-card-${id}` },
    MONO0 + offsetMs,
    WALL0 + offsetMs,
  ).state;
}

describe("enqueue", () => {
  it("stamps a stable UUID, monotonic elapsed and provisional status", () => {
    const { item, duplicate } = enqueue(
      freshQueue(),
      { id: "uuid-1", direction: "IN", credential: "fictional-card" },
      MONO0 + 90_000,
      WALL0 + 90_000,
    );
    expect(duplicate).toBe(false);
    expect(item).toMatchObject({ id: "uuid-1", elapsedMs: 90_000, status: "PROVISIONAL", attempts: 0 });
    expect(item.deviceCapturedAt).toBe(new Date(WALL0 + 90_000).toISOString());
  });

  it("keeps the original item on a duplicate UUID", () => {
    const first = queued(freshQueue(), "uuid-1");
    const again = enqueue(
      first,
      { id: "uuid-1", direction: "OUT", credential: "different" },
      MONO0 + 120_000,
      WALL0 + 120_000,
    );
    expect(again.duplicate).toBe(true);
    expect(again.state.items).toHaveLength(1);
    expect(again.item.direction).toBe("IN");
  });

  it("refuses capture after the 8-hour grant expires", () => {
    expect(() =>
      enqueue(
        freshQueue(),
        { id: "uuid-1", direction: "IN", credential: "x" },
        MONO0 + 9 * 60 * 60 * 1000,
        WALL0 + 9 * 60 * 60 * 1000,
      ),
    ).toThrowError(QueueRefusalError);
  });

  it("quarantines instead of re-anchoring when the monotonic clock resets", () => {
    try {
      enqueue(freshQueue(), { id: "uuid-1", direction: "IN", credential: "x" }, 500, WALL0 + 60_000);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(QueueRefusalError);
      expect((error as QueueRefusalError).refusal).toBe("ANCHOR_RESET");
      expect((error as QueueRefusalError).state.quarantine).not.toBeNull();
    }
  });

  it("labels every queued item provisional, never confirmed", () => {
    const state = queued(freshQueue(), "uuid-1");
    expect(provisionalLabel(state.items[0]!)).toMatch(/Provisional — not yet confirmed/);
    expect(state.items[0]!.status).toBe("PROVISIONAL");
  });
});

describe("batching and payload", () => {
  it("caps batches at 25 and builds the sync payload shape", () => {
    let state = freshQueue();
    for (let i = 0; i < 30; i += 1) state = queued(state, `uuid-${i}`, (i + 1) * 1000);
    const batch = nextBatch(state);
    expect(batch).toHaveLength(25);
    const payload = buildSyncPayload(state, batch);
    expect(payload[0]).toEqual({
      id: "uuid-0",
      direction: "IN",
      credential: "fictional-card-uuid-0",
      elapsedMs: 1000,
      deviceCapturedAt: new Date(WALL0 + 1000).toISOString(),
      identityConfirmed: true,
    });
    expect(new Set(payload.map((p) => p.id)).size).toBe(25);
  });

  it("returns no batch while quarantined", () => {
    const state = quarantineOnScopeMismatch(queued(freshQueue(), "uuid-1"), null, WALL0);
    expect(nextBatch(state)).toEqual([]);
  });
});

describe("applyAcks", () => {
  it("retires ACCEPTED, REVIEW and REJECTED with a durable ack record each", () => {
    let state = freshQueue();
    state = queued(state, "a");
    state = queued(state, "b");
    state = queued(state, "c");
    const result = applyAcks(
      state,
      [
        { id: "a", status: "ACCEPTED", reason: null, replayed: false },
        { id: "b", status: "REVIEW", reason: "PRESENCE_REVIEW_SEQUENCE", replayed: false },
        { id: "c", status: "REJECTED", reason: "PRESENCE_CARD_INVALID", replayed: true },
      ],
      WALL0 + 300_000,
    );
    expect(result.state.items).toEqual([]);
    expect(result.retired.map((ack) => ack.status)).toEqual(["ACCEPTED", "REVIEW", "REJECTED"]);
    expect(result.state.acks).toHaveLength(3);
    expect(result.state.acks.find((ack) => ack.id === "c")?.replayed).toBe(true);
  });

  it("keeps RETRY items queued, provisional, with attempts bumped", () => {
    const state = queued(freshQueue(), "a");
    const result = applyAcks(state, [{ id: "a", status: "RETRY", reason: "TRY_LATER" }], WALL0 + 300_000);
    expect(result.retainedForRetry).toEqual(["a"]);
    expect(result.state.items).toHaveLength(1);
    expect(result.state.items[0]).toMatchObject({ status: "PROVISIONAL", attempts: 1, lastRetryReason: "TRY_LATER" });
    expect(result.state.acks).toEqual([]);
    expect(provisionalLabel(result.state.items[0]!)).toMatch(/retry/);
  });

  it("keeps items that received no ack and ignores foreign acks", () => {
    let state = queued(freshQueue(), "a");
    state = queued(state, "b");
    const result = applyAcks(
      state,
      [
        { id: "a", status: "ACCEPTED" },
        { id: "not-ours", status: "ACCEPTED" },
      ],
      WALL0 + 300_000,
    );
    expect(result.state.items.map((item) => item.id)).toEqual(["b"]);
    expect(result.ignoredAckIds).toEqual(["not-ours"]);
  });

  it("does not duplicate an ack record when an ack replays", () => {
    const state = queued(freshQueue(), "a");
    const once = applyAcks(state, [{ id: "a", status: "REVIEW", reason: "R" }], WALL0).state;
    const twice = applyAcks(once, [{ id: "a", status: "REVIEW", reason: "R", replayed: true }], WALL0).state;
    expect(twice.acks).toHaveLength(1);
  });
});

describe("quarantine and retention", () => {
  it("quarantines on sign-out, tenant change and operator change", () => {
    const state = queued(freshQueue(), "a");
    expect(quarantineOnScopeMismatch(state, null, WALL0).quarantine).not.toBeNull();
    expect(
      quarantineOnScopeMismatch(state, { tenantId: "school-2", operatorId: "user-1" }, WALL0).quarantine,
    ).not.toBeNull();
    expect(
      quarantineOnScopeMismatch(state, { tenantId: "school-1", operatorId: "user-2" }, WALL0).quarantine,
    ).not.toBeNull();
    expect(
      quarantineOnScopeMismatch(state, { tenantId: "school-1", operatorId: "user-1" }, WALL0).quarantine,
    ).toBeNull();
  });

  it("prunes ack records after retention and quarantines stale captures without deleting them", () => {
    let state = queued(freshQueue(), "a");
    state = applyAcks(state, [{ id: "a", status: "ACCEPTED" }], WALL0).state;
    state = queued(state, "b");
    const later = applyRetention(state, WALL0 + 8 * 24 * 60 * 60 * 1000);
    expect(later.acks).toEqual([]);
    expect(later.items.map((item) => item.id)).toEqual(["b"]);
    expect(later.quarantine).not.toBeNull();
  });
});
