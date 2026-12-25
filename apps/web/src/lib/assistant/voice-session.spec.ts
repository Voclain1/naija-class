import { describe, expect, it } from "vitest";
import { applyCaptionDelta, captionForFinal, classifyMicError, micErrorCopy, PendingTranscriptQueue, SeenTranscriptItems } from "./voice-session";

describe("voice session helpers", () => {
  it("classifies microphone failures with recovery copy", () => {
    expect(classifyMicError(new DOMException("x", "NotAllowedError"))).toBe("denied");
    expect(micErrorCopy("denied")).toContain("browser settings");
    expect(classifyMicError(new DOMException("x", "NotFoundError"))).toBe("no-microphone");
    expect(classifyMicError(new DOMException("x", "NotReadableError"))).toBe("busy");
  });
  it("keeps captions on their provider item and dedupes finals", () => {
    let caption = applyCaptionDelta(null, "a", "Abeg ");
    caption = applyCaptionDelta(caption, "a", "prepare invoice");
    expect(caption.text).toBe("Abeg prepare invoice");
    expect(applyCaptionDelta(caption, "b", "new").text).toBe("new");
    expect(captionForFinal(caption, "b")).toEqual(caption);
    expect(captionForFinal(caption, "a")).toBeNull();
    const seen = new SeenTranscriptItems();
    expect(seen.accept("a")).toBe(true); expect(seen.accept("a")).toBe(false);
  });
  it("queues a barge-in transcript instead of dropping it", () => {
    const queue = new PendingTranscriptQueue();
    expect(queue.offer("first", true)).toBe("queued");
    expect(queue.offer("latest", true)).toBe("queued");
    expect(queue.take()).toBe("latest");
    expect(queue.offer("now", false)).toBe("send");
  });
});
