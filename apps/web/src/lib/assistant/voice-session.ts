export type MicErrorKind = "denied" | "no-microphone" | "busy" | "insecure" | "unknown";
export function classifyMicError(error: unknown): MicErrorKind {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") return "denied";
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "no-microphone";
  if (name === "NotReadableError" || name === "TrackStartError") return "busy";
  if (name === "SecurityError") return "insecure";
  return "unknown";
}
export function micErrorCopy(kind: MicErrorKind): string {
  switch (kind) {
    case "denied": return "Microphone access was blocked. Allow microphone for this site in your browser settings, then try again. On iPhone: Settings → Safari → Microphone. On Android Chrome: site settings → Microphone.";
    case "no-microphone": return "No microphone was found. Connect or enable a microphone, then try again, or continue typing.";
    case "busy": return "Your microphone is being used by another app or call. Close it, then try again, or continue typing.";
    case "insecure": return "Voice needs a secure SchoolKit page and microphone permission. Continue typing, or open SchoolKit directly and try again.";
    default: return "Voice could not start. Try again, or continue typing.";
  }
}
export interface VoiceCaption { itemId: string; text: string }
export function applyCaptionDelta(current: VoiceCaption | null, itemId: string, text: string): VoiceCaption {
  return current?.itemId === itemId ? { itemId, text: current.text + text } : { itemId, text };
}
export function captionForFinal(current: VoiceCaption | null, itemId: string): VoiceCaption | null {
  return current?.itemId === itemId ? null : current;
}
export class SeenTranscriptItems {
  private seen = new Set<string>();
  accept(itemId: string): boolean {
    if (this.seen.has(itemId)) return false;
    this.seen.add(itemId);
    if (this.seen.size > 100) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}
export class PendingTranscriptQueue {
  private pending: string | null = null;
  offer(text: string, processing: boolean): "send" | "queued" {
    if (!processing) return "send";
    this.pending = text; // latest wins; barge-in utterance is never silently dropped
    return "queued";
  }
  take(): string | null { const text = this.pending; this.pending = null; return text; }
  clear(): void { this.pending = null; }
}
