import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Resend } from "resend";

import { InternalError } from "@school-kit/types";

import { Sentry } from "../../observability/sentry";
import { redactEmail } from "../redact.js";

// ---------------------------------------------------------------------------
// Resend wrapper — Phase 4 / Slice 6. Extracted from FinanceService, which
// previously held its own `this.resend` field initialized straight from
// process.env (finance.service.ts, Phase 3 Slice 10). Centralising it here
// means guardian-invite email (this slice) and fee reminders (extended by
// this slice, see finance.service.ts) share one Resend client and one
// tested send path, per docs/modules/phase-4.md §8 D5.
//
// Lazy-checked per call (mirrors PaystackService/TermiiService), not at
// boot — the app still starts with RESEND_API_KEY absent, callers get
// `{sent:0, skipped:N}`-style degraded behavior instead of a crash.
// ---------------------------------------------------------------------------

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly client: Resend | null;

  constructor(private readonly config: ConfigService) {
    const key = config.get<string>("RESEND_API_KEY");
    // CI writes a placeholder key (scripts/ci/write-env.sh) so config
    // validation passes while no test may call Resend — the same convention
    // AiGenerationService uses for ANTHROPIC_API_KEY. A placeholder is not a
    // credential: treat it as unconfigured rather than attempting a real
    // send that hangs or fails against the provider.
    const usable = key && !key.includes("placeholder") && !key.includes("not_used_in_ci") ? key : null;
    if (!usable) {
      this.logger.warn("RESEND_API_KEY is not set — emails will not be sent");
    }
    this.client = usable ? new Resend(usable) : null;
  }

  get isConfigured(): boolean {
    return this.client !== null;
  }

  /**
   * `purpose` names the email for operators (e.g. "staff-password-reset"); it
   * travels to Sentry as a tag, since the subject can carry a child's name.
   */
  async send(params: {
    to: string;
    subject: string;
    html: string;
    purpose?: string;
    replyTo?: string;
    // The school this email speaks for, shown as "<school> via SchoolKit" in
    // the inbox (docs/modules/school-identity.md). Omit for SchoolKit's own
    // mail to a school (owner invitations, setup nudges).
    schoolName?: string;
  }): Promise<void> {
    if (!this.client) {
      throw new InternalError("RESEND_API_KEY is not configured on this server");
    }

    // Resend's SDK returns { data, error } — it does NOT throw on an
    // API-level failure (an invalid `to`, a suspended domain, etc.), only on
    // a network-level failure. Both must be checked; FinanceService's
    // pre-extraction code only had the try/catch, which meant an API-level
    // `error` was silently swallowed as a "successful" send.
    //
    // Every failure also goes to Sentry (2026-10-08). Several callers must
    // answer the same whatever happens (forgot-password cannot reveal whether
    // an address exists), so they catch this and only log; before this, a
    // dead mail provider showed up nowhere an operator looks.
    let failure: string | null = null;
    try {
      const { error } = await this.client.emails.send({
        from: emailFrom(params.schoolName),
        to: params.to,
        subject: params.subject,
        html: params.html,
        ...(params.replyTo ? { replyTo: params.replyTo } : {}),
      });
      if (error) failure = error.message;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    if (failure !== null) {
      this.logger.error(`Resend send to ${redactEmail(params.to)} failed: ${failure}`);
      Sentry.captureMessage("Email send failed", {
        level: "error",
        tags: { component: "email", purpose: params.purpose ?? "unspecified" },
        extra: { to: redactEmail(params.to), reason: failure },
      });
      throw new InternalError(`Email send failed: ${failure}`);
    }
  }

  /**
   * One email, with the outcome classified rather than thrown (2026-11-09,
   * docs/modules/reminder-campaigns.md). The campaign journal needs to tell
   * "Resend answered and refused it" (REJECTED: nothing was sent) from "we do
   * not know whether Resend accepted it" (UNKNOWN: a network failure, a
   * timeout, or a server-side error after the request left), because an
   * UNKNOWN send is never retried automatically. `idempotencyKey` is passed
   * as Resend's Idempotency-Key header (SDK-documented); the campaign does not
   * rely on it for safety. Logs carry no address, subject or body.
   */
  async sendWithOutcome(params: {
    to: string;
    subject: string;
    html: string;
    schoolName?: string;
    replyTo?: string;
    idempotencyKey?: string;
    purpose: string;
  }): Promise<{ status: "ACCEPTED"; providerRef: string | null } | { status: "REJECTED" | "UNKNOWN"; reason: string }> {
    if (!this.client) return { status: "REJECTED", reason: "EMAIL_NOT_CONFIGURED" };
    try {
      const { data, error } = await this.client.emails.send(
        { from: emailFrom(params.schoolName), to: params.to, subject: params.subject, html: params.html, ...(params.replyTo ? { replyTo: params.replyTo } : {}) },
        params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined,
      );
      if (error) {
        const code = error.name ?? "error";
        // Resend answered with a client error: it did not take the email. A
        // missing status or a 5xx can follow a request it already accepted.
        const unknown = error.statusCode === null || error.statusCode >= 500 || code === "concurrent_idempotent_requests";
        this.logger.warn(`Resend ${params.purpose} send ${unknown ? "uncertain" : "refused"}: ${code}`);
        return { status: unknown ? "UNKNOWN" : "REJECTED", reason: `PROVIDER_${code.toUpperCase()}` };
      }
      return { status: "ACCEPTED", providerRef: data?.id ?? null };
    } catch {
      this.logger.warn(`Resend ${params.purpose} send uncertain: no answer`);
      return { status: "UNKNOWN", reason: "PROVIDER_NO_ANSWER" };
    }
  }

  /**
   * Phase 9 / CP8.3 — up to 100 emails in one call (Resend's batch send), for
   * announcement emails. Returns each email's Resend id, in order. Throws on
   * any failure, so the caller marks the whole batch failed; the addresses
   * never reach a log line (count only).
   */
  async sendBatch(
    items: { to: string; subject: string; html: string; headers?: Record<string, string>; tags?: { name: string; value: string }[] }[],
    params: { schoolName?: string; purpose: string },
  ): Promise<string[]> {
    if (!this.client) {
      throw new InternalError("RESEND_API_KEY is not configured on this server");
    }
    if (items.length === 0) return [];
    if (items.length > 100) throw new InternalError("A batch holds at most 100 emails.");
    let failure: string | null = null;
    let ids: string[] = [];
    try {
      const from = emailFrom(params.schoolName);
      const { data, error } = await this.client.batch.send(items.map((i) => ({ from, ...i })));
      if (error) failure = error.message;
      else ids = (data?.data ?? []).map((d) => d.id);
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }
    if (failure === null && ids.length !== items.length) failure = `expected ${items.length} ids, got ${ids.length}`;
    if (failure !== null) {
      this.logger.error(`Resend batch of ${items.length} failed: ${failure}`);
      Sentry.captureMessage("Email batch failed", {
        level: "error",
        tags: { component: "email", purpose: params.purpose },
        extra: { count: items.length, reason: failure },
      });
      throw new InternalError(`Email batch failed: ${failure}`);
    }
    return ids;
  }
}

const FROM_ADDRESS = "no-reply@schoolkit.ng";

// A quoted display name in front of the one sending address. The school's name
// is typed by the school, so anything that could end the quoted string or
// start a second header line is removed before it reaches the header.
export function emailFrom(schoolName: string | undefined): string {
  const name = (schoolName ?? "")
    .replace(/[\r\n]/g, " ")
    .replace(/["\\<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return name ? `"${name} via SchoolKit" <${FROM_ADDRESS}>` : FROM_ADDRESS;
}
