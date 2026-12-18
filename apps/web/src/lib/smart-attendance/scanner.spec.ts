import { describe, expect, it, vi } from "vitest";

import {
  cameraErrorMessage,
  classifyCameraError,
  createDecodeQueue,
  createDuplicateSuppressor,
  createWedgeBuffer,
  isDuplicateDecode,
  isEditableTarget,
  outcomeFeedback,
} from "./scanner";

// All credentials below are fictional test strings, never real cards.

function typeBurst(
  buffer: ReturnType<typeof createWedgeBuffer>,
  text: string,
  startAt: number,
  gapMs: number,
): string | null {
  let now = startAt;
  for (const key of text) {
    expect(buffer.push(key, now)).toBeNull();
    now += gapMs;
  }
  return buffer.push("Enter", now);
}

describe("wedge buffer", () => {
  it("emits a rapid burst terminated by Enter", () => {
    const buffer = createWedgeBuffer();
    expect(typeBurst(buffer, "sk-presence:v1:fictional-0001", 1_000, 8)).toBe(
      "sk-presence:v1:fictional-0001",
    );
  });

  it("emits a portal URL credential intact, punctuation included", () => {
    const buffer = createWedgeBuffer();
    const url = "https://school.example/id/abc-123_XYZ";
    expect(typeBurst(buffer, url, 0, 5)).toBe(url);
  });

  it("ignores human-paced typing followed by Enter", () => {
    const buffer = createWedgeBuffer();
    expect(typeBurst(buffer, "manual-entry", 0, 140)).toBeNull();
  });

  it("restarts the burst after a slow gap instead of gluing words together", () => {
    const buffer = createWedgeBuffer();
    // Operator typed "gate" slowly, then a scanner burst follows.
    expect(typeBurst(buffer, "gate", 0, 200)).toBeNull();
    expect(typeBurst(buffer, "CARD-0042", 5_000, 6)).toBe("CARD-0042");
  });

  it("rejects bursts shorter than the minimum length", () => {
    const buffer = createWedgeBuffer();
    expect(typeBurst(buffer, "ab", 0, 5)).toBeNull();
  });

  it("rejects a burst whose Enter arrives late (not scanner-terminated)", () => {
    const buffer = createWedgeBuffer();
    let now = 0;
    for (const key of "CARD-0042") {
      buffer.push(key, now);
      now += 5;
    }
    expect(buffer.push("Enter", now + 2_000)).toBeNull();
  });

  it("ignores non-printable keys and clears on Escape", () => {
    const buffer = createWedgeBuffer();
    buffer.push("Shift", 0);
    buffer.push("Tab", 5);
    expect(typeBurst(buffer, "CARD-9", 10, 5)).toBe("CARD-9");

    const escaped = createWedgeBuffer();
    escaped.push("C", 0);
    escaped.push("A", 5);
    escaped.push("Escape", 10);
    expect(escaped.push("Enter", 15)).toBeNull();
  });

  it("handles back-to-back scans from a queue at the gate", () => {
    const buffer = createWedgeBuffer();
    expect(typeBurst(buffer, "CARD-0001", 0, 6)).toBe("CARD-0001");
    expect(typeBurst(buffer, "CARD-0002", 400, 6)).toBe("CARD-0002");
  });
});

describe("editable target detection", () => {
  it("treats form fields and content-editable regions as typing", () => {
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
  });

  it("treats body/buttons and null as wedge-capture territory", () => {
    expect(isEditableTarget({ tagName: "BODY" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
  });
});

describe("duplicate suppression", () => {
  it("suppresses the same code inside the window, accepts it after", () => {
    const suppressor = createDuplicateSuppressor(2_500);
    expect(suppressor.shouldAccept("CARD-0001", 1_000)).toBe(true);
    expect(suppressor.shouldAccept("CARD-0001", 1_400)).toBe(false);
    expect(suppressor.shouldAccept("CARD-0001", 3_499)).toBe(false);
    expect(suppressor.shouldAccept("CARD-0001", 3_500)).toBe(true);
  });

  it("accepts a different code immediately (next person in line)", () => {
    const suppressor = createDuplicateSuppressor(2_500);
    expect(suppressor.shouldAccept("CARD-0001", 1_000)).toBe(true);
    expect(suppressor.shouldAccept("CARD-0002", 1_100)).toBe(true);
    // …and the first card again is now a fresh decode, not a duplicate.
    expect(suppressor.shouldAccept("CARD-0001", 1_200)).toBe(true);
  });

  it("reset forgets the last code", () => {
    const suppressor = createDuplicateSuppressor(2_500);
    expect(suppressor.shouldAccept("CARD-0001", 1_000)).toBe(true);
    suppressor.reset();
    expect(suppressor.shouldAccept("CARD-0001", 1_100)).toBe(true);
  });

  it("isDuplicateDecode is a pure window check", () => {
    expect(isDuplicateDecode(null, "CARD-1", 0)).toBe(false);
    expect(isDuplicateDecode({ code: "CARD-1", at: 100 }, "CARD-1", 200, 2_500)).toBe(true);
    expect(isDuplicateDecode({ code: "CARD-1", at: 100 }, "CARD-2", 200, 2_500)).toBe(false);
    expect(isDuplicateDecode({ code: "CARD-1", at: 100 }, "CARD-1", 2_600, 2_500)).toBe(false);
  });
});

describe("camera error classification", () => {
  const secure = { isSecureContext: true, hasMediaDevices: true };
  const named = (name: string) => Object.assign(new Error(name), { name });

  it("maps permission failures to denied", () => {
    expect(classifyCameraError(named("NotAllowedError"), secure)).toBe("denied");
    expect(classifyCameraError(named("SecurityError"), secure)).toBe("denied");
  });

  it("maps missing devices to no-camera", () => {
    expect(classifyCameraError(named("NotFoundError"), secure)).toBe("no-camera");
    expect(classifyCameraError(named("OverconstrainedError"), secure)).toBe("no-camera");
  });

  it("maps a busy device to in-use", () => {
    expect(classifyCameraError(named("NotReadableError"), secure)).toBe("in-use");
    expect(classifyCameraError(named("AbortError"), secure)).toBe("in-use");
  });

  it("lets environment outrank the thrown error", () => {
    // Insecure origins can surface as NotAllowedError; the fix is HTTPS,
    // not a permission prompt that will never appear.
    expect(
      classifyCameraError(named("NotAllowedError"), {
        isSecureContext: false,
        hasMediaDevices: false,
      }),
    ).toBe("insecure");
    expect(
      classifyCameraError(null, { isSecureContext: true, hasMediaDevices: false }),
    ).toBe("unsupported");
  });

  it("falls back to unknown for anything unrecognised", () => {
    expect(classifyCameraError(new Error("boom"), secure)).toBe("unknown");
    expect(classifyCameraError(null, secure)).toBe("unknown");
    expect(classifyCameraError("nope", secure)).toBe("unknown");
  });

  it("every kind has operator-facing copy pointing at a fallback", () => {
    for (const kind of ["denied", "no-camera", "in-use", "insecure", "unsupported", "unknown"] as const) {
      expect(cameraErrorMessage(kind)).toMatch(/manual entry/i);
    }
  });
});

describe("outcome feedback mapping", () => {
  it("RECORDED and CORRECTED are successes", () => {
    for (const outcome of ["RECORDED", "CORRECTED"]) {
      const feedback = outcomeFeedback(outcome);
      expect(feedback.tone).toBe("success");
      expect(feedback.sound).toBe("success");
      expect(feedback.vibrate.length).toBeGreaterThan(0);
    }
  });

  it("ALREADY_IN and NO_OPEN_VISIT warn — never the success chime", () => {
    for (const outcome of ["ALREADY_IN", "NO_OPEN_VISIT"]) {
      const feedback = outcomeFeedback(outcome);
      expect(feedback.tone).toBe("warning");
      expect(feedback.sound).toBe("warning");
      // Double buzz distinguishes a duplicate by feel alone.
      expect(feedback.vibrate.length).toBeGreaterThan(1);
    }
  });

  it("unknown outcomes fail safe to error feedback", () => {
    expect(outcomeFeedback("SOMETHING_NEW").tone).toBe("error");
    expect(outcomeFeedback("").sound).toBe("error");
  });
});

describe("decode queue", () => {
  it("processes rapid consecutive scans one at a time, in order", async () => {
    const seen: string[] = [];
    let release: (() => void) | null = null;
    const queue = createDecodeQueue({
      process: (code) =>
        new Promise<void>((resolve) => {
          seen.push(code);
          release = resolve;
        }),
    });

    expect(queue.enqueue("CARD-0001")).toBe(true);
    expect(queue.enqueue("CARD-0002")).toBe(true);
    expect(queue.enqueue("CARD-0003")).toBe(true);
    expect(queue.isBusy()).toBe(true);
    expect(queue.pendingCount()).toBe(2);
    expect(seen).toEqual(["CARD-0001"]);

    release!();
    await vi.waitFor(() => expect(seen).toEqual(["CARD-0001", "CARD-0002"]));
    release!();
    await vi.waitFor(() => expect(seen).toEqual(["CARD-0001", "CARD-0002", "CARD-0003"]));
    release!();
    await vi.waitFor(() => expect(queue.isBusy()).toBe(false));
  });

  it("drops a code already active or pending, and reports overflow", async () => {
    const dropped: string[] = [];
    let release: (() => void) | null = null;
    const queue = createDecodeQueue({
      maxPending: 1,
      onDropped: (code, reason) => dropped.push(`${code}:${reason}`),
      process: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });

    expect(queue.enqueue("CARD-0001")).toBe(true); // active
    expect(queue.enqueue("CARD-0001")).toBe(false); // duplicate of active
    expect(queue.enqueue("CARD-0002")).toBe(true); // pending (full now)
    expect(queue.enqueue("CARD-0002")).toBe(false); // duplicate of pending
    expect(queue.enqueue("CARD-0003")).toBe(false); // overflow
    expect(dropped).toEqual(["CARD-0001:duplicate", "CARD-0002:duplicate", "CARD-0003:full"]);

    release!();
    await vi.waitFor(() => expect(queue.pendingCount()).toBe(0));
    release!();
  });

  it("a failing processor does not wedge the queue", async () => {
    const seen: string[] = [];
    const queue = createDecodeQueue({
      process: async (code) => {
        seen.push(code);
        if (code === "CARD-BAD") throw new Error("lookup failed");
      },
    });
    queue.enqueue("CARD-BAD");
    queue.enqueue("CARD-0002");
    await vi.waitFor(() => expect(seen).toEqual(["CARD-BAD", "CARD-0002"]));
    await vi.waitFor(() => expect(queue.isBusy()).toBe(false));
  });

  it("clear drops pending codes without touching the active one", async () => {
    const seen: string[] = [];
    let release: (() => void) | null = null;
    const queue = createDecodeQueue({
      process: (code) =>
        new Promise<void>((resolve) => {
          seen.push(code);
          release = resolve;
        }),
    });
    queue.enqueue("CARD-0001");
    queue.enqueue("CARD-0002");
    queue.clear();
    expect(queue.pendingCount()).toBe(0);
    release!();
    await vi.waitFor(() => expect(queue.isBusy()).toBe(false));
    expect(seen).toEqual(["CARD-0001"]);
  });
});
