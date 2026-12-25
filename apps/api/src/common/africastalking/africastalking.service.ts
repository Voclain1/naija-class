import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

// ---------------------------------------------------------------------------
// Africa's Talking SMS provider — prepared behind a default-off flag while
// the Nigeria transactional sender ID "SchoolKit" is under telco review
// (application ATPR-0007494, submitted 2026-12-25 Lagos).
//
// This service is intentionally NOT wired into paid dispatch yet. The paid
// gateway's pricing key, provider account binding and delivery-report inbox
// are Termii-shaped today (TERMII_SMS, termiiAccountId, messaging_termii_*);
// switching dispatch to Africa's Talking needs that generalization plus a
// verified AT rate and sender-ID approval. Until then Termii remains the
// only dispatch provider and paid sending stays governed by the existing
// MESSAGING_PAID_ENABLED / profile / wallet gates.
//
// API shape: POST {base}/version1/messaging, form-encoded username/to/
// message/from/bulkSMSMode=1, apiKey header. The transactional bind is a
// property of the approved sender ID registration, not a request flag.
// Africa's Talking offers no idempotency key SchoolKit has verified, so
// none is sent and UNKNOWN outcomes must never be auto-retried.
// ---------------------------------------------------------------------------

export type AfricaTalkingSmsOutcome =
  | { status: "ACCEPTED"; providerRef: string | null }
  | { status: "REJECTED" | "UNKNOWN"; reason: string };

interface AfricaTalkingRecipient {
  statusCode?: number;
  status?: string;
  messageId?: string;
}

interface AfricaTalkingSendResponse {
  SMSMessageData?: {
    Recipients?: AfricaTalkingRecipient[];
  };
}

const DEFAULT_BASE_URL = "https://api.africastalking.com";
// 100 Processed, 101 Sent, 102 Queued: the provider took the message.
// Anything else in a readable answer is a refusal for that recipient.
const ACCEPTED_STATUS_CODES = new Set([100, 101, 102]);

@Injectable()
export class AfricaTalkingService {
  private readonly logger = new Logger(AfricaTalkingService.name);
  private readonly enabled: boolean;
  private readonly username: string;
  private readonly apiKey: string;
  private readonly senderId: string;
  private readonly baseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.enabled = config.get<string>("AFRICASTALKING_SMS_ENABLED") === "on";
    this.username = config.get<string>("AFRICASTALKING_USERNAME") ?? "schoolkit";
    const key = config.get<string>("AFRICASTALKING_API_KEY");
    this.apiKey = key && key !== "replace-me" ? key : "";
    this.senderId = config.get<string>("AFRICASTALKING_SENDER_ID") ?? "SchoolKit";
    this.baseUrl = (config.get<string>("AFRICASTALKING_BASE_URL") ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (this.enabled && !this.apiKey) {
      this.logger.warn("AFRICASTALKING_SMS_ENABLED is on but AFRICASTALKING_API_KEY is not configured");
    }
  }

  get isConfigured(): boolean {
    return this.enabled && this.username !== "" && this.apiKey !== "";
  }

  /**
   * One transactional SMS, outcome classified rather than thrown, mirroring
   * TermiiService.sendSmsWithOutcome. `to` may be normalized Nigerian format
   * with or without the leading + (234... / +234...); anything else is
   * rejected locally rather than guessed. Logs carry no number or text.
   */
  async sendSmsWithOutcome(
    to: string,
    message: string,
    senderId?: string,
  ): Promise<AfricaTalkingSmsOutcome> {
    if (!this.isConfigured) return { status: "REJECTED", reason: "SMS_NOT_CONFIGURED" };
    const recipient = /^\+?234\d{10}$/.test(to) ? (to.startsWith("+") ? to : `+${to}`) : null;
    if (!recipient) return { status: "REJECTED", reason: "INVALID_RECIPIENT" };
    if (!message.trim()) return { status: "REJECTED", reason: "EMPTY_MESSAGE" };
    const from = senderId ?? this.senderId;
    if (!/^[A-Za-z0-9]{1,11}$/.test(from)) {
      return { status: "REJECTED", reason: "INVALID_SENDER_ID" };
    }

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/version1/messaging`, {
        method: "POST",
        headers: {
          apiKey: this.apiKey,
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          username: this.username,
          to: recipient,
          message,
          from,
          bulkSMSMode: "1",
        }).toString(),
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
    } catch {
      this.logger.warn("Africa's Talking send uncertain: no answer");
      return { status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" };
    }
    if (res.status >= 500) {
      this.logger.warn(`Africa's Talking send uncertain: HTTP ${res.status}`);
      return { status: "UNKNOWN", reason: `PROVIDER_HTTP_${res.status}` };
    }
    if (!res.ok) {
      this.logger.warn(`Africa's Talking send refused: HTTP ${res.status}`);
      return { status: "REJECTED", reason: `PROVIDER_HTTP_${res.status}` };
    }
    const json = (await res.json().catch(() => null)) as AfricaTalkingSendResponse | null;
    const entry = json?.SMSMessageData?.Recipients?.[0];
    if (!entry || typeof entry.statusCode !== "number") {
      return { status: "UNKNOWN", reason: "PROVIDER_UNREADABLE_ANSWER" };
    }
    if (!ACCEPTED_STATUS_CODES.has(entry.statusCode)) {
      this.logger.warn(`Africa's Talking send refused: statusCode ${entry.statusCode}`);
      return { status: "REJECTED", reason: `PROVIDER_STATUS_${entry.statusCode}` };
    }
    return { status: "ACCEPTED", providerRef: entry.messageId ?? null };
  }
}
