"use client";

import { Mic, MicOff, PhoneOff, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { normaliseVoiceProviderEvent, type VoiceBlocker, type VoiceSessionStartDto } from "@school-kit/types";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/use-auth";
import { voiceReadinessCopy } from "@/lib/assistant/voice-readiness";
import { assistantVoiceApi } from "@/lib/assistant/voice-api";
import { applyCaptionDelta, captionForFinal, classifyMicError, micErrorCopy, PendingTranscriptQueue, SeenTranscriptItems, type VoiceCaption } from "@/lib/assistant/voice-session";

/**
 * Realtime voice transport UI. No microphone access before a user click.
 * No browser speech-recognition fallback, persistence or analytics.
 * Transcripts are passed to the parent Assistant for its shared conversation.
 */
export function AssistantVoiceControls({ onTranscript, onDropToText }: { onTranscript: (text: string, sessionId: string, signal: AbortSignal) => Promise<{ turnId: string; token: string; text: string } | null>; onDropToText?: (draft: string) => void }) {
  const { roles } = useAuth();
  const canManage = roles.some((role) => role.key === "owner");
  const [blockers, setBlockers] = useState<VoiceBlocker[]>([]);
  const [unsupported, setUnsupported] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [phase, setPhase] = useState<"idle" | "notice" | "connecting" | "listening" | "user-speaking" | "thinking" | "speaking" | "reconnecting" | "error">("idle");
  const [muted, setMuted] = useState(false);
  const [connected, setConnected] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [caption, setCaption] = useState<VoiceCaption | null>(null);
  const [error, setError] = useState("");
  const session = useRef<VoiceSessionStartDto | null>(null);
  const peer = useRef<RTCPeerConnection | null>(null);
  const track = useRef<MediaStreamTrack | null>(null);
  const heartbeat = useRef<ReturnType<typeof setInterval> | null>(null);
  const connecting = useRef(false);
  const playback = useRef<HTMLAudioElement | null>(null);
  const turnAbort = useRef<AbortController | null>(null);
  const speechAbort = useRef<AbortController | null>(null);
  const processing = useRef(false);
  const interrupted = useRef(false);
  const connectingGeneration = useRef(0);
  const pendingTranscript = useRef(new PendingTranscriptQueue());
  const seenItems = useRef(new SeenTranscriptItems());
  const captionRef = useRef<VoiceCaption | null>(null);
  const disconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatFailures = useRef(0);

  useEffect(() => {
    let alive = true;
    if (typeof RTCPeerConnection === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setUnsupported(true);
      setAvailable(false);
      return;
    }
    void assistantVoiceApi.capabilities().then((cap) => {
      if (!alive) return;
      setBlockers(cap.blockers);
      setAvailable(cap.available && cap.blockers.length === 0 && cap.transports.includes("webrtc"));
    }).catch(() => { if (alive) setAvailable(false); });
    return () => { alive = false; };
  }, []);

  const stop = useCallback(() => {
    if (heartbeat.current) clearInterval(heartbeat.current);
    heartbeat.current = null;
    connectingGeneration.current += 1;
    interrupted.current = true;
    processing.current = false;
    turnAbort.current?.abort();
    turnAbort.current = null;
    speechAbort.current?.abort();
    speechAbort.current = null;
    playback.current?.pause();
    if (playback.current?.src.startsWith("blob:")) URL.revokeObjectURL(playback.current.src);
    playback.current = null;
    track.current?.stop();
    track.current = null;
    peer.current?.close();
    peer.current = null;
    const id = session.current?.session.sessionId;
    session.current = null;
    connecting.current = false;
    setMuted(false);
    setConnected(false);
    setRemaining(null);
    setCaption(null); captionRef.current = null; pendingTranscript.current.clear();
    if (disconnectTimer.current) clearTimeout(disconnectTimer.current);
    setPhase("idle");
    if (id) void assistantVoiceApi.end(id).catch(() => undefined);
  }, []);

  useEffect(() => () => {
    // Stop capture synchronously on unmount, including account/school change.
    connectingGeneration.current += 1;
    interrupted.current = true;
    turnAbort.current?.abort();
    turnAbort.current = null;
    speechAbort.current?.abort();
    playback.current?.pause();
    if (playback.current?.src.startsWith("blob:")) URL.revokeObjectURL(playback.current.src);
    track.current?.stop();
    peer.current?.close();
    if (heartbeat.current) clearInterval(heartbeat.current);
    if (session.current) void assistantVoiceApi.end(session.current.session.sessionId).catch(() => undefined);
  }, []);

  const processTranscript = useCallback(async (text: string): Promise<void> => {
    const id = session.current?.session.sessionId;
    if (!id) return;
    if (pendingTranscript.current.offer(text, processing.current) === "queued") {
      setError("Heard you — one moment while I finish the current reply.");
      return;
    }
    const generation = connectingGeneration.current;
    const current = () => generation === connectingGeneration.current && session.current?.session.sessionId === id;
    processing.current = true;
    interrupted.current = false;
    setPhase("thinking");
    const turn = new AbortController();
    turnAbort.current = turn;
    try {
      const speech = await onTranscript(text, id, turn.signal);
      if (!speech || interrupted.current || !current()) return;
      const controller = new AbortController();
      speechAbort.current = controller;
      const response = await assistantVoiceApi.speech(id, { turnId: speech.turnId, token: speech.token, text: speech.text }, controller.signal);
      const blob = await response.blob();
      if (controller.signal.aborted || interrupted.current || !current()) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      playback.current = audio;
      const finishPlayback = (failed: boolean) => {
        if (!current() || playback.current !== audio) return;
        URL.revokeObjectURL(url);
        playback.current = null;
        if (failed) setError("Could not play the voice reply. The text reply is available.");
        setPhase("listening");
      };
      audio.onended = () => finishPlayback(false);
      audio.onerror = () => finishPlayback(true);
      setPhase("speaking");
      await audio.play().catch(() => finishPlayback(true));
    } catch {
      if (current() && !interrupted.current) setError("Spoken reply unavailable. The text reply is still in the conversation.");
    } finally {
      if (current()) {
        turnAbort.current = null;
        processing.current = false;
        if (!playback.current) setPhase("listening");
        const queued = pendingTranscript.current.take();
        if (queued && session.current) void processTranscript(queued);
      }
    }
  }, [onTranscript]);

  const start = useCallback(async () => {
    if (connecting.current || session.current) return;
    connecting.current = true;
    const generation = ++connectingGeneration.current;
    setError("");
    setPhase("connecting");
    let mic: MediaStream | null = null;
    try {
      // Acquire the mic inside the Continue gesture (iOS) and before creating
      // a server session, so a denial creates no session.
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const started = await assistantVoiceApi.start();
      if (generation !== connectingGeneration.current) {
        mic.getTracks().forEach((track) => track.stop());
        void assistantVoiceApi.end(started.session.sessionId).catch(() => undefined);
        return;
      }
      session.current = started;
      setConnected(true);
      setRemaining(started.session.usage.secondsRemaining);
      if (generation !== connectingGeneration.current) {
        mic.getTracks().forEach((t) => t.stop());
        return;
      }
      const audioTrack = mic.getAudioTracks()[0];
      if (!audioTrack) throw new Error("Microphone not available");
      track.current = audioTrack;
      const pc = new RTCPeerConnection();
      peer.current = pc;
      pc.addTrack(audioTrack, mic);
      const dc = pc.createDataChannel(started.credential?.dataChannel ?? "oai-events");
      dc.onmessage = (message) => {
        if (generation !== connectingGeneration.current) return;
        try {
          const event = normaliseVoiceProviderEvent(JSON.parse(message.data));
          if (event.type === "speech.started") {
            if (playback.current || processing.current) {
              interrupted.current = true;
              turnAbort.current?.abort();
              speechAbort.current?.abort();
              playback.current?.pause();
              if (playback.current?.src.startsWith("blob:")) URL.revokeObjectURL(playback.current.src);
              playback.current = null;
              void assistantVoiceApi.interrupt(started.session.sessionId, { at: processing.current ? "thinking" : "speaking" }).catch(() => undefined);
            }
            setCaption(null); captionRef.current = null;
            setPhase("user-speaking");
          }
          if (event.type === "speech.stopped") setPhase("listening");
          if (event.type === "transcript.delta") { const next = applyCaptionDelta(captionRef.current, event.itemId, event.text); captionRef.current = next; setCaption(next); }
          if (event.type === "transcript.final") {
            const next = captionForFinal(captionRef.current, event.itemId); captionRef.current = next; setCaption(next);
            if (seenItems.current.accept(event.itemId) && event.text.trim() && session.current) void processTranscript(event.text.trim());
          }
          if (event.type === "transcript.failed" && captionRef.current?.itemId === event.itemId) {
            const next = { itemId: event.itemId, text: "I didn't catch that. Please try again." }; captionRef.current = next; setCaption(next);
          }
          if (event.type === "provider.error") {
            const draft = captionRef.current?.text ?? "";
            stop(); setError("Voice connection interrupted. Your words were moved to the text box.");
            if (draft) onDropToText?.(draft);
          }
        } catch {
          // Ignore unknown provider events, never render untrusted wire data.
        }
      };
      pc.onconnectionstatechange = () => {
        if (generation !== connectingGeneration.current) return;
        if (pc.connectionState === "disconnected") {
          setPhase("reconnecting");
          if (disconnectTimer.current) clearTimeout(disconnectTimer.current);
          disconnectTimer.current = setTimeout(() => {
            const draft = captionRef.current?.text ?? "";
            stop(); setError("Voice disconnected. Your words were moved to the text box — try voice again or continue typing.");
            if (draft) onDropToText?.(draft);
          }, 5000);
        }
        if (pc.connectionState === "connected" && disconnectTimer.current) {
          clearTimeout(disconnectTimer.current); disconnectTimer.current = null; setPhase("listening");
        }
        if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          const draft = captionRef.current?.text ?? "";
          stop(); setError("Voice disconnected. Your words were moved to the text box — try voice again or continue typing.");
          if (draft) onDropToText?.(draft);
        }
      };
      const offer = await pc.createOffer();
      if (generation !== connectingGeneration.current) return;
      await pc.setLocalDescription(offer);
      if (generation !== connectingGeneration.current) return;
      let answer: string;
      if (started.credential) {
        const response = await fetch(started.credential.connectUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${started.credential.clientSecret}`, "Content-Type": "application/sdp" },
          body: pc.localDescription?.sdp ?? "",
        });
        if (!response.ok) throw new Error("Could not establish voice connection");
        answer = await response.text();
      } else {
        // Server-mediated: the server creates the provider call; the browser never holds a provider key.
        answer = (await assistantVoiceApi.connect(started.session.sessionId, pc.localDescription?.sdp ?? "")).sdp;
      }
      if (generation !== connectingGeneration.current) return;
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      if (generation !== connectingGeneration.current) return;
      heartbeat.current = setInterval(() => {
        if (session.current) void assistantVoiceApi.heartbeat(session.current.session.sessionId)
          .then((updated) => { heartbeatFailures.current = 0;
            if (generation !== connectingGeneration.current) return;
            if (updated.status !== "ACTIVE") { setError("Voice session ended. Continue in text chat."); stop(); return; }
            setRemaining(updated.usage.secondsRemaining);
          }).catch(() => {
            if (generation !== connectingGeneration.current) return;
            heartbeatFailures.current += 1;
            if (heartbeatFailures.current < 3) { setPhase("reconnecting"); return; }
            const draft = captionRef.current?.text ?? "";
            stop(); setError("Voice session lost. Your words were moved to the text box.");
            if (draft) onDropToText?.(draft);
          });
      }, Math.max(5, started.limits.heartbeatSeconds) * 1000);
      setPhase("listening");
    } catch (error) {
      mic?.getTracks().forEach((t) => t.stop());
      if (generation === connectingGeneration.current) {
        stop();
        setError(error instanceof DOMException ? micErrorCopy(classifyMicError(error)) : "Voice is unavailable. Try again, or continue with text chat.");
      }
    } finally {
      if (generation === connectingGeneration.current) connecting.current = false;
    }
  }, [onDropToText, processTranscript, stop]);

  if (!available) return <p role="status" className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
    {available === null ? "Checking voice availability…" : voiceReadinessCopy(blockers, canManage, unsupported)}
  </p>;
  return (
    <section aria-label="Voice assistant" className="border-t border-border px-4 py-2">
      <div className="flex items-center gap-2">
        {!connected && phase === "notice" ? (
          <div className="w-full space-y-2 text-xs text-muted-foreground" role="note" aria-label="Voice privacy notice">
            <p><strong className="text-foreground">Before you speak:</strong> your live audio is sent to our speech provider to transcribe it. Do not say student names, phone numbers, health details or money details. For this pilot, use fictional data only. Voice can never approve anything — approvals stay as taps on cards.</p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" className="h-11" onClick={() => void start()}>I understand — continue</Button>
              <Button type="button" variant="outline" size="sm" className="h-11" onClick={() => { setPhase("idle"); onDropToText?.(""); }}>Continue typing</Button>
            </div>
          </div>
        ) : !connected ? (
          <Button type="button" variant="outline" size="sm" className="h-11" onClick={() => { setError(""); setPhase("notice"); }} disabled={phase === "connecting"}>
            {phase === "connecting" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Mic className="mr-2 h-4 w-4" />}
            {phase === "connecting" ? "Connecting…" : error ? "Try voice again" : "Start voice"}
          </Button>
        ) : (
          <>
            <span role="status" className="mr-auto text-xs text-muted-foreground">{muted ? "Muted" : phase === "speaking" ? "Assistant speaking…" : phase === "thinking" ? "Thinking…" : phase === "reconnecting" ? "Reconnecting…" : phase === "connecting" ? "Connecting…" : "Voice connected"}</span>
            <Button type="button" variant="outline" size="sm" className="h-11 w-11" aria-label={muted ? "Unmute microphone" : "Mute microphone"} disabled={phase === "connecting"} onClick={() => {
              if (!track.current) return;
              track.current.enabled = muted;
              setMuted(!muted);
            }}>{muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}</Button>
            <Button type="button" variant="outline" size="sm" className="h-11 w-11" onClick={stop} aria-label="End voice session"><PhoneOff className="h-4 w-4" /></Button>
          </>
        )}
        {!connected && phase === "connecting" && <Button type="button" variant="ghost" size="sm" onClick={stop}>Cancel connection</Button>}
      </div>
      {connected && remaining !== null && remaining < 120 && <p role="status" className="mt-2 text-xs text-muted-foreground">About {Math.max(1, Math.ceil(remaining / 60))} minute(s) remaining</p>}
      {caption && <p className="mt-2 max-h-24 overflow-y-auto break-words text-xs text-muted-foreground">{caption.text}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    </section>
  );
}
