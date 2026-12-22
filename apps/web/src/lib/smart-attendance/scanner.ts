// Gate scanner decode engine for Smart Attendance.
//
// Three input routes, one contract — every route yields a raw credential
// string to the caller's onDecode/onCode and nothing else:
//   1. Camera: native BarcodeDetector where the browser ships it
//      (Chromium/Android), otherwise a lazy dynamic import of
//      @zxing/browser (Safari/iOS). The ZXing chunk is only fetched when a
//      camera scan actually starts on a browser without BarcodeDetector,
//      so Chromium gate devices never download it.
//   2. USB/Bluetooth keyboard-wedge scanners: rapid keystrokes terminated
//      by Enter, captured globally while ignoring real typing in fields.
//   3. Manual entry is the page's own form; it does not live here.
//
// Credential hygiene: a decoded credential exists only as the argument of
// the callback (and, briefly, inside the duplicate suppressor / decode
// queue below). It is never stored, logged, or sent to analytics from
// this module. The suppressor keeps only the last code in memory so the
// same card held in front of the camera does not fire repeatedly; it is
// dropped on reset()/stop().
//
// @zxing/browser 0.2.1 evaluation (recorded at adoption): MIT licence,
// peer @zxing/library Apache-2.0, no install scripts, no known advisories
// at evaluation time. The project is in maintenance mode — that risk is
// accepted because the surface used here is tiny (BrowserQRCodeReader
// decodeFromStream) and the native BarcodeDetector path remains primary
// wherever available, so ZXing can be swapped without touching callers.

// ---------------------------------------------------------------------------
// Camera error classification (pure)
// ---------------------------------------------------------------------------

export type CameraErrorKind =
  | "denied" // user/OS refused permission
  | "no-camera" // no device, or none matching constraints
  | "in-use" // device busy / unreadable
  | "insecure" // not a secure context — getUserMedia unavailable by design
  | "unsupported" // browser has no mediaDevices at all
  | "unknown";

export class CameraScannerError extends Error {
  readonly kind: CameraErrorKind;

  constructor(kind: CameraErrorKind, message?: string) {
    super(message ?? cameraErrorMessage(kind));
    this.name = "CameraScannerError";
    this.kind = kind;
  }
}

export interface CameraEnvironment {
  isSecureContext?: boolean;
  hasMediaDevices?: boolean;
}

/**
 * Classify a getUserMedia failure (or pre-flight environment) into a kind
 * the UI can act on. Pure: pass `env` explicitly in tests.
 */
export function classifyCameraError(error: unknown, env: CameraEnvironment = {}): CameraErrorKind {
  // Environment problems outrank the thrown error: on an insecure origin
  // some browsers throw NotAllowedError, but "allow camera" copy would send
  // the operator chasing a permission prompt that can never appear.
  if (env.isSecureContext === false) return "insecure";
  if (env.hasMediaDevices === false) return "unsupported";

  const name =
    error !== null && typeof error === "object" && "name" in error
      ? String((error as { name: unknown }).name)
      : "";

  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
    case "PermissionDeniedError": // legacy
      return "denied";
    case "NotFoundError":
    case "OverconstrainedError":
    case "DevicesNotFoundError": // legacy
      return "no-camera";
    case "NotReadableError":
    case "TrackStartError": // legacy
    case "AbortError":
      return "in-use";
    case "TypeError":
      // getUserMedia called with no/!valid constraints, or mediaDevices
      // itself missing in very old browsers.
      return "unsupported";
    default:
      return "unknown";
  }
}

export function cameraErrorMessage(kind: CameraErrorKind): string {
  switch (kind) {
    case "denied":
      return "Camera access was blocked. Allow camera permission for this site in the browser, or use a scanner or manual entry below.";
    case "no-camera":
      return "No camera was found on this device. Use a scanner or manual entry below.";
    case "in-use":
      return "The camera is busy in another app or tab. Close it there, then try again — or use manual entry below.";
    case "insecure":
      return "Camera scanning needs a secure (HTTPS) connection. Use a scanner or manual entry below.";
    case "unsupported":
      return "This browser cannot use the camera for scanning. Use a scanner or manual entry below.";
    case "unknown":
      return "The camera could not be started. Try again, or use manual entry below.";
  }
}

function currentCameraEnvironment(): Required<CameraEnvironment> {
  const hasWindow = typeof window !== "undefined";
  return {
    isSecureContext: hasWindow ? window.isSecureContext : false,
    hasMediaDevices:
      hasWindow &&
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === "function",
  };
}

export function isCameraScanningSupported(): boolean {
  const env = currentCameraEnvironment();
  return env.isSecureContext && env.hasMediaDevices;
}

// ---------------------------------------------------------------------------
// Duplicate suppression (pure)
// ---------------------------------------------------------------------------

export const DEFAULT_DUPLICATE_WINDOW_MS = 2_500;

/** True when `code` is the same credential accepted moments ago. */
export function isDuplicateDecode(
  last: { code: string; at: number } | null,
  code: string,
  now: number,
  windowMs: number = DEFAULT_DUPLICATE_WINDOW_MS,
): boolean {
  if (!last) return false;
  return last.code === code && now - last.at < windowMs;
}

export interface DuplicateSuppressor {
  /** Returns true (and remembers the code) when this decode should be acted on. */
  shouldAccept(code: string, now?: number): boolean;
  reset(): void;
}

/**
 * A card held in front of the camera decodes many times a second. Accept
 * the first decode, suppress repeats of the same code inside the window,
 * and always accept a different code immediately (next person in line).
 */
export function createDuplicateSuppressor(
  windowMs: number = DEFAULT_DUPLICATE_WINDOW_MS,
): DuplicateSuppressor {
  let last: { code: string; at: number } | null = null;
  return {
    shouldAccept(code, now = Date.now()) {
      if (isDuplicateDecode(last, code, now, windowMs)) return false;
      last = { code, at: now };
      return true;
    },
    reset() {
      last = null;
    },
  };
}

// ---------------------------------------------------------------------------
// Rapid consecutive scan queue (pure-ish)
// ---------------------------------------------------------------------------

export interface DecodeQueue {
  /**
   * Offer a decoded credential. Returns false when dropped (already
   * pending, or queue full) so the caller can give "slow down" feedback
   * instead of silently losing a person.
   */
  enqueue(code: string): boolean;
  /** Number waiting, excluding the one being processed. */
  pendingCount(): number;
  isBusy(): boolean;
  clear(): void;
}

/**
 * Serialises decoded credentials through an async processor (lookup →
 * operator confirmation → record). At a busy gate the next card is often
 * presented while the operator is still confirming the previous person;
 * queueing a few codes keeps the line moving without ever running two
 * confirmations at once. Credentials live only in this in-memory queue
 * and are dropped as each is processed or on clear().
 */
export function createDecodeQueue(options: {
  process: (code: string) => Promise<void>;
  maxPending?: number;
  onDropped?: (code: string, reason: "duplicate" | "full") => void;
}): DecodeQueue {
  const maxPending = options.maxPending ?? 4;
  const pending: string[] = [];
  let active: string | null = null;

  async function drain(): Promise<void> {
    if (active !== null) return;
    const next = pending.shift();
    if (next === undefined) return;
    active = next;
    try {
      await options.process(next);
    } catch {
      // The processor owns its own error UI; a rejection must not wedge
      // the queue for everyone behind this person.
    } finally {
      active = null;
      void drain();
    }
  }

  return {
    enqueue(code) {
      if (code === active || pending.includes(code)) {
        options.onDropped?.(code, "duplicate");
        return false;
      }
      if (pending.length >= maxPending) {
        options.onDropped?.(code, "full");
        return false;
      }
      pending.push(code);
      void drain();
      return true;
    },
    pendingCount: () => pending.length,
    isBusy: () => active !== null,
    clear() {
      pending.length = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Keyboard-wedge scanner capture (pure buffer + thin DOM listener)
// ---------------------------------------------------------------------------

export interface WedgeBufferOptions {
  /** Max gap between keystrokes for the burst to count as a scanner. */
  maxInterKeyMs?: number;
  /** Shortest burst accepted as a credential (guards stray Enters). */
  minLength?: number;
}

export interface WedgeBuffer {
  /**
   * Feed one key. Returns the completed credential when Enter terminates
   * a rapid burst, otherwise null.
   */
  push(key: string, now: number): string | null;
  reset(): void;
}

/**
 * Wedge scanners "type" the whole credential in a few tens of
 * milliseconds and finish with Enter. A human cannot sustain sub-60ms
 * gaps, so any slower keystroke restarts the buffer — normal typing
 * (including in the manual-entry field, which the listener ignores
 * anyway) never assembles into a phantom scan.
 */
export function createWedgeBuffer(options: WedgeBufferOptions = {}): WedgeBuffer {
  const maxInterKeyMs = options.maxInterKeyMs ?? 60;
  const minLength = options.minLength ?? 4;
  let chars: string[] = [];
  let lastAt: number | null = null;

  function reset() {
    chars = [];
    lastAt = null;
  }

  return {
    push(key, now) {
      if (key === "Enter") {
        const rapid = lastAt !== null && now - lastAt <= maxInterKeyMs;
        const code = chars.join("");
        reset();
        return rapid && code.length >= minLength ? code : null;
      }
      if (key === "Escape") {
        reset();
        return null;
      }
      // Printable single characters only; Shift/Tab/arrows/F-keys and
      // dead keys never form part of a credential.
      if (key.length !== 1) return null;
      if (lastAt === null || now - lastAt > maxInterKeyMs) {
        // Idle, or a human-paced gap: this keystroke starts a new burst.
        chars = [key];
      } else {
        chars.push(key);
      }
      lastAt = now;
      return null;
    },
    reset,
  };
}

/** True when the event target is a field the operator is typing into. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export interface WedgeCapture {
  dispose(): void;
}

/**
 * Listen globally for wedge-scanner bursts. Keystrokes aimed at inputs,
 * textareas, selects, or content-editable regions are ignored — the
 * manual credential field handles its own Enter. Modifier combos
 * (Ctrl/Cmd/Alt) are shortcuts, never scans.
 */
export function createWedgeCapture(options: {
  onCode: (code: string) => void;
  target?: Pick<Window, "addEventListener" | "removeEventListener">;
  buffer?: WedgeBufferOptions;
}): WedgeCapture {
  const target = options.target ?? (typeof window !== "undefined" ? window : undefined);
  const buffer = createWedgeBuffer(options.buffer);
  if (!target) return { dispose() {} };

  const listener = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      buffer.reset();
      return;
    }
    if (isEditableTarget(event.target)) {
      buffer.reset();
      return;
    }
    const code = buffer.push(event.key, event.timeStamp || Date.now());
    if (code !== null) {
      // Stop the terminating Enter from also activating a focused button.
      event.preventDefault();
      options.onCode(code);
    }
  };

  target.addEventListener("keydown", listener as EventListener);
  return {
    dispose() {
      target.removeEventListener("keydown", listener as EventListener);
      buffer.reset();
    },
  };
}

// ---------------------------------------------------------------------------
// Outcome feedback mapping (pure)
// ---------------------------------------------------------------------------

export type FeedbackTone = "success" | "warning" | "error";
export type FeedbackSound = "success" | "warning" | "error";

export interface OutcomeFeedback {
  tone: FeedbackTone;
  sound: FeedbackSound;
  /** navigator.vibrate pattern; empty = no vibration. */
  vibrate: number[];
}

/**
 * How each scan outcome should feel at the gate. RECORDED/CORRECTED are
 * unambiguous successes; ALREADY_IN / NO_OPEN_VISIT mean "this person is
 * known but nothing changed" — amber, a double buzz, never the success
 * chime, so the operator does not wave through a duplicate by ear.
 * Unknown outcomes fail safe to error feedback.
 */
export function outcomeFeedback(outcome: string): OutcomeFeedback {
  switch (outcome) {
    case "RECORDED":
    case "CORRECTED":
      return { tone: "success", sound: "success", vibrate: [60] };
    case "ALREADY_IN":
    case "NO_OPEN_VISIT":
      return { tone: "warning", sound: "warning", vibrate: [50, 60, 50] };
    default:
      return { tone: "error", sound: "error", vibrate: [160] };
  }
}

export const ERROR_FEEDBACK: OutcomeFeedback = {
  tone: "error",
  sound: "error",
  vibrate: [160],
};

// ---------------------------------------------------------------------------
// Sound + vibration (guarded, mutable)
// ---------------------------------------------------------------------------

export interface FeedbackSounds {
  play(sound: FeedbackSound): void;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  /** Release the AudioContext (page unmount). */
  dispose(): void;
}

const TONE_SEQUENCES: Record<FeedbackSound, { frequency: number; at: number; duration: number }[]> = {
  // Rising two-tone: recorded.
  success: [
    { frequency: 880, at: 0, duration: 0.09 },
    { frequency: 1318, at: 0.1, duration: 0.14 },
  ],
  // Same pitch twice: known person, nothing recorded.
  warning: [
    { frequency: 587, at: 0, duration: 0.1 },
    { frequency: 587, at: 0.16, duration: 0.1 },
  ],
  // Low descending buzz: invalid card / failure.
  error: [
    { frequency: 233, at: 0, duration: 0.16 },
    { frequency: 175, at: 0.17, duration: 0.22 },
  ],
};

/**
 * WebAudio beeps, created lazily on first play (autoplay policies require
 * a user gesture before an AudioContext can run; the operator's first tap
 * on the page satisfies it, and resume() is attempted on every play).
 * Sound is a redundant channel only — every outcome is also shown and
 * announced, so muting never hides information.
 */
export function createFeedbackSounds(options: { muted?: boolean } = {}): FeedbackSounds {
  let muted = options.muted ?? false;
  let context: AudioContext | null = null;

  function ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    context ??= new Ctor();
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    return context;
  }

  return {
    play(sound) {
      if (muted) return;
      const ctx = ensureContext();
      if (!ctx) return;
      const start = ctx.currentTime;
      for (const tone of TONE_SEQUENCES[sound]) {
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = tone.frequency;
        // Short attack/decay envelope — a bare square start/stop clicks.
        gain.gain.setValueAtTime(0.0001, start + tone.at);
        gain.gain.exponentialRampToValueAtTime(0.18, start + tone.at + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + tone.at + tone.duration);
        oscillator.connect(gain).connect(ctx.destination);
        oscillator.start(start + tone.at);
        oscillator.stop(start + tone.at + tone.duration + 0.02);
      }
    },
    setMuted(next) {
      muted = next;
    },
    isMuted: () => muted,
    dispose() {
      if (context) void context.close().catch(() => undefined);
      context = null;
    },
  };
}

/** Guarded vibration — unsupported devices and desktops simply no-op. */
export function vibrate(pattern: number[]): void {
  if (pattern.length === 0) return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(pattern);
    }
  } catch {
    // Some browsers throw when vibration is blocked by policy; feedback
    // sound + visuals already carry the outcome.
  }
}

// ---------------------------------------------------------------------------
// Camera decode engine
// ---------------------------------------------------------------------------

export type ScannerEngine = "barcode-detector" | "zxing";

export interface CameraScannerHandle {
  /** Stop decoding, stop every camera track, detach from the video element. Idempotent. */
  stop(): void;
  readonly engine: ScannerEngine;
}

export interface CameraScannerOptions {
  onDecode: (code: string) => void;
  /** Non-fatal runtime decode errors (fatal start failures reject instead). */
  onError?: (error: CameraScannerError) => void;
  duplicateWindowMs?: number;
  facingMode?: "environment" | "user";
}

// Minimal BarcodeDetector surface (not yet in TypeScript's DOM lib).
interface DetectedBarcode {
  rawValue: string;
  format: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}

function barcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === "function" ? ctor : null;
}

async function createBarcodeDetector(): Promise<BarcodeDetectorLike | null> {
  const Ctor = barcodeDetectorCtor();
  if (!Ctor) return null;
  try {
    const formats = await Ctor.getSupportedFormats();
    if (!formats.includes("qr_code")) return null;
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

/**
 * Start camera scanning into `video`. Resolves once decoding is running;
 * rejects with CameraScannerError (classified) when the camera cannot be
 * used at all, so the page can show the manual-entry fallback.
 *
 * Decodes pass through duplicate suppression before onDecode; rapid
 * distinct cards are delivered in order and the caller serialises them
 * (see createDecodeQueue).
 */
export async function startCameraScanner(
  video: HTMLVideoElement,
  options: CameraScannerOptions,
): Promise<CameraScannerHandle> {
  const env = currentCameraEnvironment();
  if (!env.isSecureContext || !env.hasMediaDevices) {
    throw new CameraScannerError(classifyCameraError(null, env));
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: options.facingMode ?? "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
  } catch (error) {
    throw new CameraScannerError(classifyCameraError(error, env));
  }

  const suppressor = createDuplicateSuppressor(options.duplicateWindowMs);
  let stopped = false;
  let rafId: number | null = null;
  let zxingControls: { stop(): void } | null = null;

  const deliver = (raw: string) => {
    if (stopped) return;
    const code = raw.trim();
    if (!code) return;
    if (suppressor.shouldAccept(code)) options.onDecode(code);
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    rafId = null;
    try {
      zxingControls?.stop();
    } catch {
      // Already stopped by the library; track cleanup below still runs.
    }
    zxingControls = null;
    for (const track of stream.getTracks()) track.stop();
    if (video.srcObject === stream) video.srcObject = null;
    suppressor.reset();
  };

  try {
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();

    const detector = await createBarcodeDetector();
    if (stopped) throw new CameraScannerError("unknown", "Scanner stopped while starting.");

    if (detector) {
      let lastDetectAt = 0;
      let detecting = false;
      const tick = (now: number) => {
        if (stopped) return;
        rafId = requestAnimationFrame(tick);
        // ~8 detections/sec is plenty for a presented card and keeps
        // low-end gate phones cool; the in-flight guard prevents overlap.
        if (detecting || now - lastDetectAt < 120 || video.readyState < 2) return;
        lastDetectAt = now;
        detecting = true;
        detector
          .detect(video)
          .then((results) => {
            for (const result of results) deliver(result.rawValue);
          })
          .catch(() => {
            // Transient frame errors (tab switch, resize) are normal;
            // persistent failure surfaces via the track ending.
          })
          .finally(() => {
            detecting = false;
          });
      };
      rafId = requestAnimationFrame(tick);
      return { stop, engine: "barcode-detector" };
    }

    // Safari/iOS path. Lazy: this chunk loads only on browsers without a
    // native detector, and only once camera scanning is requested.
    const { BrowserQRCodeReader } = await import("@zxing/browser");
    if (stopped) throw new CameraScannerError("unknown", "Scanner stopped while starting.");
    const reader = new BrowserQRCodeReader();
    zxingControls = await reader.decodeFromStream(stream, video, (result) => {
      // The callback also fires with a NotFoundException for every frame
      // without a code — that is the normal "keep looking" signal.
      if (result) deliver(result.getText());
    });
    if (stopped) {
      stop();
      throw new CameraScannerError("unknown", "Scanner stopped while starting.");
    }
    return { stop, engine: "zxing" };
  } catch (error) {
    stop();
    if (error instanceof CameraScannerError) throw error;
    // ZXing chunk failed to load, video.play() rejected, etc. The camera
    // itself was granted, so this is not a permission problem.
    options.onError?.(new CameraScannerError("unknown"));
    throw new CameraScannerError("unknown");
  }
}
