"use client";

// Dedicated gate operator workspace for Smart Attendance.
//
// Deliberately OUTSIDE the (admin) and (teacher) shells: gate operators
// (security, front desk) may hold neither role set. Access is determined
// by station assignment, not role — RequireAuth with no `roles` only
// proves a signed-in staff session, and GET /stations?mine=true returns
// just the stations this operator may run. An empty list means "not
// assigned", never "wrong role".
//
// Flow per person: decode (camera / wedge scanner / manual entry) →
// lookup → operator visually confirms displayName + holderKind against
// the person in front of them → Confirm & record sends
// identityConfirmed:true. Direction is the operator's explicit IN/OUT
// choice and is never auto-toggled after a scan.
//
// Credential hygiene: a credential lives only in component state/refs
// for the person currently being processed (plus the short in-memory
// decode queue). It is never persisted, logged, put in the URL, or shown
// in the recent-scans list.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Camera, Check, Clock, RefreshCw, Smartphone, X } from "lucide-react";

import { RequireAuth } from "@/components/auth/require-auth";
import { ApiError } from "@/lib/api-client";
import { buildLoginUrl } from "@/lib/auth/session-end";
import {
  listStations,
  lookup,
  mobileLookup,
  mobileScan,
  scan,
} from "@/lib/smart-attendance/smart-attendance-api";
import { isMobileCredential, outcomeLabel, scanFeedback } from "@/lib/smart-attendance/logic";

// Derived from the core API wrappers so this page cannot drift from the
// contract types they return.
type Station = Awaited<ReturnType<typeof listStations>>[number];
type Direction = "IN" | "OUT";
type HolderKind = Awaited<ReturnType<typeof lookup>>["holderKind"];
import {
  CameraScannerError,
  cameraErrorMessage,
  createDecodeQueue,
  createFeedbackSounds,
  createWedgeCapture,
  ERROR_FEEDBACK,
  outcomeFeedback,
  startCameraScanner,
  vibrate,
  type CameraErrorKind,
  type CameraScannerHandle,
  type DecodeQueue,
  type FeedbackSounds,
  type FeedbackTone,
} from "@/lib/smart-attendance/scanner";

const MAX_RECENT = 12;
const FEEDBACK_MS = 3_200;

interface PendingPerson {
  stationId: string;
  credential: string;
  displayName: string;
  holderKind: HolderKind;
  /** Direction snapshot at lookup time — toggling mid-confirm must not rewrite this person. */
  direction: Direction;
  /** Idempotency UUID, minted once per person; retries reuse it. */
  scanId: string;
}

interface Feedback {
  tone: FeedbackTone;
  headline: string;
  detail: string;
  key: number;
}

interface RecentScan {
  displayName: string;
  holderKind: HolderKind;
  direction: Direction;
  outcome: string;
  at: Date;
}

function holderKindLabel(kind: HolderKind): string {
  return kind === "STUDENT" ? "Student" : "Staff";
}

function newScanId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // crypto.randomUUID needs a secure context; a gate tablet on a plain
  // HTTP LAN address still needs a valid UUID for idempotency.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const TONE_STYLES: Record<FeedbackTone, string> = {
  success: "bg-[#0E5C43] text-white",
  warning: "bg-[#E0A52E] text-[#3A2A05]",
  error: "bg-[#B3261E] text-white",
};

export default function GatePage() {
  return (
    <RequireAuth>
      <GateWorkspace />
    </RequireAuth>
  );
}

function GateWorkspace() {
  const [stations, setStations] = useState<Station[] | null>(null);
  const [stationsError, setStationsError] = useState<string | null>(null);
  const [stationId, setStationId] = useState<string>("");
  const [direction, setDirection] = useState<Direction>("IN");

  const [pending, setPending] = useState<PendingPerson | null>(null);
  const [busy, setBusy] = useState<"lookup" | "recording" | null>(null);
  const [recordFailed, setRecordFailed] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [recent, setRecent] = useState<RecentScan[]>([]);
  const [queuedCount, setQueuedCount] = useState(0);

  const [cameraState, setCameraState] = useState<"off" | "starting" | "on" | "error">("off");
  const [cameraErrorKind, setCameraErrorKind] = useState<CameraErrorKind | null>(null);
  const [manualCode, setManualCode] = useState("");
  const [muted, setMuted] = useState(false);
  const [online, setOnline] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraRef = useRef<CameraScannerHandle | null>(null);
  const cameraWantedRef = useRef(false);
  const cameraGenerationRef = useRef(0);
  const soundsRef = useRef<FeedbackSounds | null>(null);
  const mutedRef = useRef(false);
  const queueRef = useRef<DecodeQueue | null>(null);
  const confirmResolverRef = useRef<(() => void) | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const scanRegionRef = useRef<HTMLDivElement | null>(null);

  // Latest-value refs so long-lived listeners (camera, wedge) never act
  // on a stale station/direction.
  const stationRef = useRef<Station | null>(null);
  const directionRef = useRef(direction);
  directionRef.current = direction;

  const station = stations?.find((s) => s.id === stationId) ?? null;
  stationRef.current = station;

  // --- feedback -----------------------------------------------------------

  const showFeedback = useCallback((tone: FeedbackTone, headline: string, detail: string) => {
    soundsRef.current ??= createFeedbackSounds({ muted: mutedRef.current });
    const mapped =
      tone === "success"
        ? outcomeFeedback("RECORDED")
        : tone === "warning"
          ? outcomeFeedback("ALREADY_IN")
          : ERROR_FEEDBACK;
    soundsRef.current.play(mapped.sound);
    vibrate(mapped.vibrate);
    setFeedback({ tone, headline, detail, key: Date.now() });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => setFeedback(null), FEEDBACK_MS);
  }, []);

  const handleApiFailure = useCallback(
    (error: unknown, context: "lookup" | "record"): string => {
      if (error instanceof ApiError) {
        if (error.status === 401) {
          setSessionExpired(true);
          return "Your session has expired. Sign in again to keep scanning — you will come back to this gate screen.";
        }
        if (error.code === "PRESENCE_CARD_INVALID" || error.status === 404) {
          return "This card or code was not recognised. Check the card and try again.";
        }
        if (error.code === "NETWORK_ERROR" || error.status === 0) {
          return context === "record"
            ? "Connection lost before the scan was confirmed. Nothing was saved on this device — reconnect and tap Retry recording."
            : "Connection lost. Offline capture is not available on the web, so this scan was not saved. Reconnect and scan again.";
        }
        if (error.status === 429) {
          return "Too many scans too quickly. Wait a few seconds, then try again.";
        }
        return error.message;
      }
      return "Something went wrong. Try scanning again.";
    },
    [],
  );

  // --- per-person processing (serialised through the decode queue) -------

  const finishPending = useCallback(() => {
    setPending(null);
    setBusy(null);
    setRecordFailed(null);
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    resolve?.();
    // Return focus to the scan region so keyboard/wedge flow continues
    // without the operator hunting for it.
    scanRegionRef.current?.focus({ preventScroll: true });
  }, []);

  const processCode = useCallback(
    async (credential: string): Promise<void> => {
      const currentStation = stationRef.current;
      if (!currentStation) {
        showFeedback("error", "No station selected", "Choose your gate station before scanning.");
        return;
      }
      const scanDirection = directionRef.current;
      setBusy("lookup");
      try {
        const holder = isMobileCredential(credential)
          ? await mobileLookup(currentStation.id, credential)
          : await lookup(currentStation.id, credential);
        setBusy(null);
        setRecordFailed(null);
        setPending({
          stationId: currentStation.id,
          credential,
          displayName: holder.displayName,
          holderKind: holder.holderKind,
          direction: scanDirection,
          scanId: newScanId(),
        });
        // Hold the queue here until the operator confirms or rejects —
        // the next decoded card waits instead of replacing this person.
        await new Promise<void>((resolve) => {
          confirmResolverRef.current = resolve;
        });
      } catch (error) {
        setBusy(null);
        const detail = handleApiFailure(error, "lookup");
        const invalid =
          error instanceof ApiError &&
          (error.code === "PRESENCE_CARD_INVALID" || error.status === 404);
        showFeedback("error", invalid ? "Card not recognised" : "Could not look up this card", detail);
      }
    },
    [handleApiFailure, showFeedback],
  );

  useEffect(() => {
    const queue = createDecodeQueue({
      process: async (code) => {
        await processCode(code);
        setQueuedCount(queue.pendingCount());
      },
      onDropped: (_code, reason) => {
        if (reason === "full") {
          showFeedback(
            "warning",
            "Slow down a moment",
            "Several people are already waiting to be confirmed. That card was not queued — scan it again once the line clears.",
          );
        }
        // Duplicates of the person on screen are expected (card held in
        // front of the camera) and stay silent.
      },
    });
    queueRef.current = queue;
    return () => {
      queue.clear();
      queueRef.current = null;
    };
  }, [processCode, showFeedback]);

  const enqueueCode = useCallback((raw: string) => {
    const code = raw.trim();
    if (!code) return;
    if (queueRef.current?.enqueue(code)) {
      setQueuedCount(queueRef.current.pendingCount());
    }
  }, []);

  // --- confirm / reject ----------------------------------------------------

  const confirmAndRecord = useCallback(async () => {
    const person = pending;
    if (!person || busy === "recording") return;
    setBusy("recording");
    setRecordFailed(null);
    try {
      const payload = {
        stationId: person.stationId,
        id: person.scanId,
        direction: person.direction,
        credential: person.credential,
        identityConfirmed: true as const,
      };
      const result = isMobileCredential(person.credential)
        ? await mobileScan(payload)
        : await scan(payload);
      const outcome = result.event.outcome;
      const mapped = scanFeedback(outcome, person.direction);
      // CORRECTED is an admin-correction outcome; if it ever surfaces at
      // the gate it is a success, not scanFeedback's error fallthrough.
      const tone: FeedbackTone =
        outcome === "CORRECTED" ? "success" : mapped.tone === "duplicate" ? "warning" : mapped.tone;
      const title = outcome === "CORRECTED" ? outcomeLabel(outcome) : mapped.title;
      setRecent((prev) =>
        [
          {
            displayName: person.displayName,
            holderKind: person.holderKind,
            direction: person.direction,
            outcome,
            at: new Date(),
          },
          ...prev,
        ].slice(0, MAX_RECENT),
      );
      showFeedback(
        tone,
        `${title} — ${person.displayName}`,
        `${holderKindLabel(person.holderKind)} · ${mapped.detail}${result.replayed ? " (This scan was already recorded — the retry was safe.)" : ""}`,
      );
      finishPending();
    } catch (error) {
      setBusy(null);
      const detail = handleApiFailure(error, "record");
      const retryable =
        error instanceof ApiError && (error.code === "NETWORK_ERROR" || error.status === 0 || error.status === 429);
      if (retryable) {
        // Keep the person on screen; Retry reuses the same scan UUID, so
        // a request that secretly reached the server replays safely
        // instead of double-recording.
        setRecordFailed(detail);
        showFeedback("error", "Not recorded yet", detail);
      } else {
        showFeedback("error", "Scan not recorded", detail);
        finishPending();
      }
    }
  }, [pending, busy, finishPending, handleApiFailure, showFeedback]);

  const rejectPending = useCallback(() => {
    if (!pending) return;
    showFeedback(
      "warning",
      "Not recorded",
      `${pending.displayName} was not recorded. Scan the correct card.`,
    );
    finishPending();
  }, [pending, finishPending, showFeedback]);

  // Focus the confirm action as soon as a person is presented.
  useEffect(() => {
    if (pending) confirmButtonRef.current?.focus({ preventScroll: true });
  }, [pending]);

  // --- stations ------------------------------------------------------------

  const loadStations = useCallback(async () => {
    setStationsError(null);
    try {
      const mine = await listStations(true);
      const usable = mine.filter((s) => s.enabled);
      setStations(usable);
      if (usable.length > 0) {
        setStationId((prev) => (usable.some((s) => s.id === prev) ? prev : usable[0]!.id));
      }
    } catch (error) {
      setStations([]);
      setStationsError(handleApiFailure(error, "lookup"));
    }
  }, [handleApiFailure]);

  useEffect(() => {
    void loadStations();
  }, [loadStations]);

  // Respect the station's configured direction. BOTH keeps the operator's
  // current explicit choice; a fixed station forces its direction.
  useEffect(() => {
    if (station && station.direction !== "BOTH") {
      setDirection(station.direction);
    }
  }, [station]);

  // --- camera lifecycle ------------------------------------------------------

  const stopCamera = useCallback(() => {
    cameraGenerationRef.current += 1;
    cameraRef.current?.stop();
    cameraRef.current = null;
    setCameraState((prev) => (prev === "error" ? prev : "off"));
  }, []);

  const startCamera = useCallback(async () => {
    const video = videoRef.current;
    if (!video || cameraRef.current) return;
    cameraWantedRef.current = true;
    const generation = ++cameraGenerationRef.current;
    setCameraState("starting");
    setCameraErrorKind(null);
    try {
      const handle = await startCameraScanner(video, {
        onDecode: enqueueCode,
      });
      if (generation !== cameraGenerationRef.current) {
        // Unmounted, hidden, or station switched while the camera was
        // starting — do not leave a live camera behind.
        handle.stop();
        return;
      }
      cameraRef.current = handle;
      setCameraState("on");
    } catch (error) {
      cameraRef.current = null;
      setCameraState("error");
      setCameraErrorKind(error instanceof CameraScannerError ? error.kind : "unknown");
    }
  }, [enqueueCode]);

  // Start automatically once a station is chosen; stop on unmount and
  // whenever the tab is hidden (a gate tablet left on another tab must
  // not hold the camera), restart on return if it was wanted.
  useEffect(() => {
    if (station) void startCamera();
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [station?.id]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        cameraGenerationRef.current += 1;
        cameraRef.current?.stop();
        cameraRef.current = null;
        setCameraState((prev) => (prev === "on" || prev === "starting" ? "off" : prev));
      } else if (cameraWantedRef.current && stationRef.current) {
        void startCamera();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [startCamera]);

  // Wedge scanner: global rapid-keystroke capture, ignoring real typing.
  useEffect(() => {
    const capture = createWedgeCapture({ onCode: enqueueCode });
    return () => capture.dispose();
  }, [enqueueCode]);

  // Online/offline honesty + cleanup.
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    const savedMute = window.localStorage.getItem("sk-gate-muted") === "1";
    mutedRef.current = savedMute;
    setMuted(savedMute);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      soundsRef.current?.dispose();
    };
  }, []);

  const toggleMuted = () => {
    setMuted((prev) => {
      const next = !prev;
      mutedRef.current = next;
      soundsRef.current ??= createFeedbackSounds({ muted: next });
      soundsRef.current.setMuted(next);
      window.localStorage.setItem("sk-gate-muted", next ? "1" : "0");
      return next;
    });
  };

  const submitManual = () => {
    if (!manualCode.trim()) return;
    enqueueCode(manualCode);
    setManualCode("");
  };

  // --- render ---------------------------------------------------------------

  const directionLocked = station !== null && station.direction !== "BOTH";

  return (
    <div className="min-h-dvh bg-[#F7F5EF] text-[#14201B]">
      <header className="bg-[#0E5C43] text-white">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0 flex-1">
            <h1 className="text-lg font-bold leading-tight sm:text-xl">Gate Scanner</h1>
            <p className="text-sm text-white/80">Smart Attendance · check people in and out</p>
          </div>
          {stations !== null && stations.length > 1 && (
            <label className="flex items-center gap-2 text-sm">
              <span className="sr-only">Gate station</span>
              <select
                value={stationId}
                onChange={(event) => setStationId(event.target.value)}
                className="min-h-11 max-w-[60vw] rounded-lg bg-white px-3 py-2 font-medium text-[#14201B] focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
              >
                {stations.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {station && stations !== null && stations.length === 1 && (
            <p className="rounded-full bg-white/15 px-3 py-1.5 text-sm font-medium">{station.name}</p>
          )}
          <button
            type="button"
            onClick={toggleMuted}
            aria-pressed={muted}
            className="min-h-11 rounded-lg bg-white/15 px-3 py-2 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
          >
            Sound {muted ? "off" : "on"}
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl px-4 pb-10 pt-4 sm:px-6">
        {/* Screen-reader announcements for every outcome. */}
        <div aria-live="polite" role="status" className="sr-only">
          {feedback ? `${feedback.headline}. ${feedback.detail}` : ""}
          {pending
            ? `Confirm identity: ${pending.displayName}, ${holderKindLabel(pending.holderKind)}, checking ${pending.direction === "IN" ? "in" : "out"}.`
            : ""}
        </div>

        {sessionExpired && (
          <div className="mb-4 rounded-2xl border border-[#B3261E]/40 bg-[#FDECEA] p-4" role="alert">
            <p className="font-semibold text-[#7A1A14]">Your session has expired</p>
            <p className="mt-1 text-sm text-[#7A1A14]">
              Scanning is paused. Sign in again and you will return straight to this gate screen —
              your station and direction choices will need a quick re-check.
            </p>
            <Link
              href={buildLoginUrl({ reason: null, next: "/gate" })}
              className="mt-3 inline-flex min-h-11 items-center rounded-lg bg-[#0E5C43] px-4 py-2 font-semibold text-white focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
            >
              Sign in again
            </Link>
          </div>
        )}

        {!online && (
          <div className="mb-4 flex gap-3 rounded-2xl border border-[#E0A52E]/60 bg-[#FFF6E0] p-4" role="alert">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#8A6108]" aria-hidden />
            <p className="text-sm text-[#5C4306]">
              <strong>You are offline.</strong> Offline capture is not available on the web — scans
              cannot be saved on this device and will not sync later. Reconnect before scanning, or
              keep a paper register until the connection returns.
            </p>
          </div>
        )}

        {stations === null && (
          <p className="py-16 text-center text-[#4A5A52]" role="status">
            Loading your gate stations…
          </p>
        )}

        {stations !== null && stations.length === 0 && (
          <div className="mx-auto max-w-lg rounded-3xl bg-white p-6 text-center shadow-sm sm:p-8">
            <Smartphone className="mx-auto h-10 w-10 text-[#0E5C43]" aria-hidden />
            <h2 className="mt-3 text-xl font-bold">No gate station assigned to you</h2>
            <p className="mt-2 text-sm leading-relaxed text-[#4A5A52]">
              {stationsError ??
                "Your account is not assigned as an operator on any enabled gate station, so there is nothing to scan with yet. Ask a school admin to assign you to a station — no admin or teacher role is needed, just the station assignment."}
            </p>
            <button
              type="button"
              onClick={() => void loadStations()}
              className="mt-5 inline-flex min-h-11 items-center gap-2 rounded-lg bg-[#0E5C43] px-4 py-2 font-semibold text-white focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
            >
              <RefreshCw className="h-4 w-4" aria-hidden /> Check again
            </button>
          </div>
        )}

        {station && (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
            <section aria-label="Scanner" className="min-w-0">
              {/* Explicit direction — never auto-toggles after a scan. */}
              <div
                role="group"
                aria-label="Scan direction"
                className="grid grid-cols-2 gap-2 rounded-3xl bg-white p-2 shadow-sm"
              >
                {(["IN", "OUT"] as const).map((value) => {
                  const selected = direction === value;
                  const disabled = directionLocked && station.direction !== value;
                  return (
                    <button
                      key={value}
                      type="button"
                      disabled={disabled}
                      aria-pressed={selected}
                      onClick={() => setDirection(value)}
                      className={`flex min-h-16 items-center justify-center gap-2 rounded-2xl text-2xl font-extrabold tracking-wide transition-colors motion-reduce:transition-none focus:outline-none focus:ring-2 focus:ring-[#E0A52E] ${
                        selected
                          ? value === "IN"
                            ? "bg-[#0E5C43] text-white"
                            : "bg-[#8A6108] text-white"
                          : "bg-[#F7F5EF] text-[#4A5A52]"
                      } ${disabled ? "cursor-not-allowed opacity-40" : ""}`}
                    >
                      {selected && <Check className="h-6 w-6" aria-hidden />}
                      {value}
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 px-1 text-sm text-[#4A5A52]">
                {directionLocked
                  ? `${station.name} is a ${station.direction === "IN" ? "check-in" : "check-out"} only station.`
                  : `Recording ${direction === "IN" ? "check-ins" : "check-outs"} at ${station.name}. Switch direction yourself when the flow changes — it never switches on its own.`}
              </p>

              {/* Camera viewport */}
              <div
                ref={scanRegionRef}
                tabIndex={-1}
                className="relative mt-3 overflow-hidden rounded-3xl bg-[#10231C] shadow-sm focus:outline-none"
              >
                <video
                  ref={videoRef}
                  className="aspect-[4/3] w-full object-cover sm:aspect-video"
                  muted
                  playsInline
                  aria-label="Camera view for scanning cards and codes"
                />
                {cameraState === "on" && !pending && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <div className="h-44 w-44 rounded-3xl border-4 border-white/70 sm:h-56 sm:w-56" aria-hidden />
                  </div>
                )}
                {cameraState !== "on" && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#10231C]/95 p-6 text-center text-white">
                    <Camera className="h-10 w-10 text-white/70" aria-hidden />
                    {cameraState === "starting" && <p role="status">Starting camera…</p>}
                    {cameraState === "off" && (
                      <>
                        <p className="max-w-sm text-sm text-white/85">
                          Camera is off. You can still scan with a USB/Bluetooth scanner, or type a
                          code manually below.
                        </p>
                        <button
                          type="button"
                          onClick={() => void startCamera()}
                          className="min-h-11 rounded-lg bg-[#E0A52E] px-4 py-2 font-semibold text-[#3A2A05] focus:outline-none focus:ring-2 focus:ring-white"
                        >
                          Turn camera on
                        </button>
                      </>
                    )}
                    {cameraState === "error" && cameraErrorKind && (
                      <>
                        <p className="max-w-md text-sm leading-relaxed text-white/90" role="alert">
                          {cameraErrorMessage(cameraErrorKind)}
                        </p>
                        <button
                          type="button"
                          onClick={() => void startCamera()}
                          className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-[#E0A52E] px-4 py-2 font-semibold text-[#3A2A05] focus:outline-none focus:ring-2 focus:ring-white"
                        >
                          <RefreshCw className="h-4 w-4" aria-hidden /> Try camera again
                        </button>
                      </>
                    )}
                  </div>
                )}
                {busy === "lookup" && (
                  <p
                    className="absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-black/70 px-4 py-1.5 text-sm font-medium text-white"
                    role="status"
                  >
                    Looking up card…
                  </p>
                )}
                {queuedCount > 0 && (
                  <p className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-4 py-1.5 text-sm font-medium text-white">
                    {queuedCount} waiting to confirm
                  </p>
                )}
              </div>

              {/* Large outcome feedback — scanning continues underneath. */}
              {feedback && (
                <div
                  key={feedback.key}
                  role={feedback.tone === "error" ? "alert" : "status"}
                  className={`mt-3 rounded-3xl p-5 shadow-sm ${TONE_STYLES[feedback.tone]}`}
                >
                  <p className="text-2xl font-extrabold leading-tight sm:text-3xl">{feedback.headline}</p>
                  <p className="mt-1 text-base opacity-90">{feedback.detail}</p>
                </div>
              )}

              {/* Manual entry — first-class fallback, always available. */}
              <form
                className="mt-3 rounded-3xl bg-white p-4 shadow-sm"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitManual();
                }}
              >
                <label htmlFor="gate-manual-code" className="text-sm font-semibold">
                  Type a card code manually
                </label>
                <p className="mt-0.5 text-sm text-[#4A5A52]">
                  For damaged cards or when the camera cannot read. A USB/Bluetooth scanner works
                  anywhere on this screen — just scan.
                </p>
                <div className="mt-3 flex gap-2">
                  <input
                    id="gate-manual-code"
                    value={manualCode}
                    onChange={(event) => setManualCode(event.target.value)}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder="Card code"
                    className="min-h-12 min-w-0 flex-1 rounded-lg border border-[#D8D2C4] bg-[#F7F5EF] px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-[#0E5C43]"
                  />
                  <button
                    type="submit"
                    disabled={!manualCode.trim()}
                    className="min-h-12 shrink-0 rounded-lg bg-[#0E5C43] px-5 py-2 font-semibold text-white disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
                  >
                    Look up
                  </button>
                </div>
              </form>

              <p className="mt-3 flex items-start gap-2 px-1 text-sm text-[#4A5A52]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                Online only: if the connection drops, scans cannot be captured offline on this
                device. Nothing is queued or synced later — reconnect and scan again.
              </p>
            </section>

            <aside className="min-w-0 lg:sticky lg:top-4 lg:self-start">
              {pending ? (
                <section
                  aria-label="Confirm identity"
                  className="rounded-3xl border-2 border-[#E0A52E] bg-white p-5 shadow-sm"
                >
                  <p className="text-sm font-semibold uppercase tracking-wide text-[#8A6108]">
                    Confirm this person · checking {pending.direction === "IN" ? "in" : "out"}
                  </p>
                  <p className="mt-2 break-words text-3xl font-extrabold leading-tight sm:text-4xl">
                    {pending.displayName}
                  </p>
                  <p className="mt-1 text-lg text-[#4A5A52]">{holderKindLabel(pending.holderKind)}</p>
                  <p className="mt-3 text-sm text-[#4A5A52]">
                    Only confirm if this is the person standing in front of you with this card.
                  </p>
                  {recordFailed && (
                    <p className="mt-3 rounded-lg bg-[#FDECEA] p-3 text-sm text-[#7A1A14]" role="alert">
                      {recordFailed}
                    </p>
                  )}
                  <div className="mt-4 grid gap-2">
                    <button
                      ref={confirmButtonRef}
                      type="button"
                      onClick={() => void confirmAndRecord()}
                      disabled={busy === "recording"}
                      className="flex min-h-16 items-center justify-center gap-2 rounded-2xl bg-[#0E5C43] px-4 py-3 text-xl font-extrabold text-white disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#E0A52E]"
                    >
                      <Check className="h-6 w-6" aria-hidden />
                      {busy === "recording"
                        ? "Recording…"
                        : recordFailed
                          ? "Retry recording"
                          : "Confirm & record"}
                    </button>
                    <button
                      type="button"
                      onClick={rejectPending}
                      disabled={busy === "recording"}
                      className="flex min-h-14 items-center justify-center gap-2 rounded-2xl border-2 border-[#B3261E]/50 bg-white px-4 py-3 text-lg font-bold text-[#B3261E] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#B3261E]"
                    >
                      <X className="h-5 w-5" aria-hidden /> Not this person
                    </button>
                  </div>
                </section>
              ) : (
                <section aria-label="Ready" className="rounded-3xl bg-white p-5 shadow-sm">
                  <h2 className="text-lg font-bold">Ready to scan</h2>
                  <p className="mt-1 text-sm leading-relaxed text-[#4A5A52]">
                    Present a card or phone code to the camera, use a scanner, or type the code.
                    You will confirm each person&apos;s name before anything is recorded.
                  </p>
                </section>
              )}

              <section aria-label="Recent scans" className="mt-4 rounded-3xl bg-white p-5 shadow-sm">
                <h2 className="flex items-center gap-2 text-lg font-bold">
                  <Clock className="h-5 w-5 text-[#0E5C43]" aria-hidden /> Recent scans
                </h2>
                {recent.length === 0 ? (
                  <p className="mt-2 text-sm text-[#4A5A52]">
                    Nothing recorded yet this session. Recent scans show here only — they are not
                    stored on this device.
                  </p>
                ) : (
                  <ul className="mt-3 divide-y divide-[#EFEAE0]">
                    {recent.map((entry, index) => (
                      <li key={`${entry.at.getTime()}-${index}`} className="flex items-baseline gap-3 py-2.5">
                        <span
                          aria-hidden
                          className={`mt-1 h-2.5 w-2.5 shrink-0 rounded-full ${
                            outcomeFeedback(entry.outcome).tone === "success"
                              ? "bg-[#0E5C43]"
                              : outcomeFeedback(entry.outcome).tone === "warning"
                                ? "bg-[#E0A52E]"
                                : "bg-[#B3261E]"
                          }`}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-semibold">{entry.displayName}</p>
                          <p className="text-sm text-[#4A5A52]">
                            {holderKindLabel(entry.holderKind)} · {entry.direction} ·{" "}
                            {outcomeLabel(entry.outcome)}
                          </p>
                        </div>
                        <time className="shrink-0 text-sm tabular-nums text-[#4A5A52]">
                          {entry.at.toLocaleTimeString("en-NG", {
                            hour: "numeric",
                            minute: "2-digit",
                          })}
                        </time>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </aside>
          </div>
        )}
      </main>
    </div>
  );
}
