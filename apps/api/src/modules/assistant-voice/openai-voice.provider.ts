import { Logger } from "@nestjs/common";

import {
  VoiceProviderError,
  type VoiceCall,
  type VoiceCallRequest,
  type VoiceCredential,
  type VoiceCredentialRequest,
  type VoiceProviderPort,
  type VoiceSpeechRequest,
  type VoiceSpeechStream,
} from "./voice-provider.port.js";

// OpenAI as the speech provider (docs/modules/assistant-voice.md, "Provider").
//
// Two REST calls, server side, with the server key:
//   POST {base}/realtime/client_secrets  → an ephemeral key for one
//        TRANSCRIPTION session (type "transcription": the provider transcribes
//        and detects turns; it does not answer, reason or call tools). The
//        browser uses it to POST its SDP offer to {base}/realtime/calls.
//   POST {base}/audio/speech            → streamed speech for server text.
//
// The request shapes follow OpenAI's published Realtime GA and Audio API
// references as understood when this was written. They could not be checked
// against the live reference from the build environment, so they are listed
// under "verify before go-live" in the module doc, and the adapter is the only
// file that changes if they differ. Provider error bodies are never read into
// logs or errors: only the HTTP status is kept.

const CREDENTIAL_TIMEOUT_MS = 8_000;
const SPEECH_CONNECT_TIMEOUT_MS = 10_000;

export class OpenAiVoiceProvider implements VoiceProviderPort {
  readonly name = "openai" as const;
  private readonly logger = new Logger(OpenAiVoiceProvider.name);

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private session(req: Omit<VoiceCredentialRequest, "ttlSeconds">) {
    const turnDetection =
      req.turnDetection.type === "semantic_vad"
        ? { type: "semantic_vad", eagerness: "auto" }
        : { type: "server_vad", threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: req.turnDetection.silenceMs };
    return {
      type: "transcription",
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24_000 },
          noise_reduction: { type: "near_field" },
          transcription: { model: req.transcriptionModel, language: req.language, prompt: req.vocabularyPrompt },
          turn_detection: turnDetection,
        },
      },
    };
  }

  /**
   * UNVERIFIED against the live reference. Believed: POST {base}/realtime/calls with the SERVER key and a multipart body
   * (`sdp` = the browser's offer, `session` = our transcription-only JSON) answers 201 with the SDP answer and a
   * `Location: /v1/realtime/calls/{call_id}` header. The call id is read from that header; no body or id from the
   * browser is trusted. Without a well-formed Location the call cannot be bound to a session, so it is refused.
   */
  async createCall(req: VoiceCallRequest): Promise<VoiceCall> {
    const form = new FormData();
    form.set("sdp", req.sdpOffer);
    form.set("session", JSON.stringify(this.session(req)));
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/realtime/calls`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS),
      });
    } catch {
      throw new VoiceProviderError("credential", null);
    }
    if (!res.ok) {
      this.logger.warn(`Voice call refused by provider: status=${res.status}`);
      throw new VoiceProviderError("credential", res.status);
    }
    const location = res.headers.get("location") ?? "";
    const callId = location.split("/").filter(Boolean).pop() ?? "";
    const answer = await res.text().catch(() => "");
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(callId) || !answer.startsWith("v=0")) {
      // The provider may already hold the call. Try to end it (we only have an id if the header was usable), then fail.
      if (/^[A-Za-z0-9_-]{8,128}$/.test(callId)) await this.endCall(callId).catch(() => undefined);
      throw new VoiceProviderError("credential", res.status);
    }
    return { sdpAnswer: answer, callId, dataChannel: "oai-events" };
  }

  async mintCredential(req: VoiceCredentialRequest): Promise<VoiceCredential> {
    const body = {
      expires_after: { anchor: "created_at", seconds: req.ttlSeconds },
      session: this.session(req),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/realtime/client_secrets`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS),
      });
    } catch {
      throw new VoiceProviderError("credential", null);
    }
    if (!res.ok) {
      this.logger.warn(`Voice credential refused by provider: status=${res.status}`);
      throw new VoiceProviderError("credential", res.status);
    }
    const json = (await res.json().catch(() => null)) as { value?: unknown; expires_at?: unknown } | null;
    const secret = typeof json?.value === "string" ? json.value : null;
    const expires = typeof json?.expires_at === "number" ? new Date(json.expires_at * 1000) : null;
    if (!secret || !expires || Number.isNaN(expires.getTime())) throw new VoiceProviderError("credential", res.status);
    return { clientSecret: secret, expiresAt: expires, connectUrl: `${this.baseUrl}/realtime/calls`, dataChannel: "oai-events" };
  }

  /**
   * UNVERIFIED against the live reference (docs could not be reached from the build environment; see "Provider-side
   * hangup" in docs/modules/assistant-voice.md). Believed: POST {base}/realtime/calls/{call_id}/hangup. Only called
   * when VOICE_PROVIDER_HANGUP=on, and only with an id that matches the safe pattern, so nothing user-supplied
   * can alter the path. A failure is logged by status and never changes the session's own end.
   */
  async endCall(callId: string): Promise<void> {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(callId)) throw new VoiceProviderError("credential", null);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/realtime/calls/${callId}/hangup`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(CREDENTIAL_TIMEOUT_MS),
      });
    } catch {
      throw new VoiceProviderError("credential", null);
    }
    // 404/410: the call is already gone, which is what was wanted.
    if (!res.ok && res.status !== 404 && res.status !== 410) {
      this.logger.warn(`Voice hangup refused by provider: status=${res.status}`);
      throw new VoiceProviderError("credential", res.status);
    }
  }

  async synthesise(req: VoiceSpeechRequest): Promise<VoiceSpeechStream> {
    // The connect timeout covers waiting for the response headers only; once
    // audio is flowing, only the caller's signal (barge-in, disconnect) ends it.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    if (req.signal.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(), SPEECH_CONNECT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/audio/speech`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          voice: req.voice,
          input: req.text,
          response_format: "mp3",
          instructions: "Speak clearly and warmly at a moderate pace, as a helpful school office assistant.",
        }),
        signal: controller.signal,
      });
    } catch {
      req.signal.removeEventListener("abort", onAbort);
      throw new VoiceProviderError("speech", null);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok || !res.body) {
      req.signal.removeEventListener("abort", onAbort);
      this.logger.warn(`Voice speech refused by provider: status=${res.status}`);
      throw new VoiceProviderError("speech", res.status);
    }
    return { contentType: res.headers.get("content-type") ?? "audio/mpeg", body: res.body as unknown as AsyncIterable<Uint8Array> };
  }
}
