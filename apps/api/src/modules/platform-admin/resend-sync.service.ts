import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

import { basePrisma, withTenant } from "@school-kit/db";
import {
  InternalError,
  type PlatformAdminResendSyncResult,
} from "@school-kit/types";

import type { PlatformAdminContext } from "../../common/auth/platform-admin-context";

// Resend audience sync (2026-12-22). One platform-admin click puts every
// registered school owner and every setup-call booker into Resend segments
// ("Registered schools" / "Setup call booked") with source + school_name
// properties, so the newsletter can be sent without exporting emails by hand.
//
// Safety rules, in order:
//  - dry-run counts first; the console only enables Sync after a dry run;
//  - internal-test, suspended/archived, test/demo/QA-looking schools and
//    example/invalid addresses never sync;
//  - a school whose notification preference has email off is opted out;
//  - an existing Resend contact's unsubscribed flag is NEVER written —
//    updates omit the field entirely, so unsubscribe always wins;
//  - counts only in responses, logs and audit metadata. No address leaves
//    this service except to Resend itself.
// The key is the existing RESEND_API_KEY env. Contacts/segments need a
// full-access Resend key; a send-only key is reported as
// RESEND_RESTRICTED_KEY instead of failing obscurely. The key value is
// never logged or returned.

export const RESEND_SEGMENTS = {
  registered: "Registered schools",
  setupCall: "Setup call booked",
} as const;

export interface SyncCandidate {
  email: string;
  firstName: string;
  lastName: string;
  schoolName: string;
  sources: Set<"registered_school" | "setup_call">;
}

export interface CandidateRow {
  email: string | null;
  firstName: string;
  lastName: string;
  schoolName: string;
  source: "registered_school" | "setup_call";
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isSyncableEmail(raw: string | null): raw is string {
  if (!raw) return false;
  const email = raw.trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return false;
  const domain = email.split("@")[1] ?? "";
  if (
    domain === "example.com" ||
    domain === "example.test" ||
    domain.endsWith(".example") ||
    domain.endsWith(".test") ||
    domain.endsWith(".invalid") ||
    domain === "schoolkit.ng"
  ) {
    return false;
  }
  const local = email.split("@")[0] ?? "";
  if (/^(test|demo|qa|verify|probe)[._+-]/.test(local)) return false;
  return true;
}

export function isTestSchool(slug: string, name: string): boolean {
  const parts = slug.toLowerCase().split(/[-_]/);
  if (parts.some((p) => ["test", "demo", "qa"].includes(p))) return true;
  return /\b(test|demo|qa)\b/i.test(name) && /\bschool\b/i.test(name)
    ? /^(demo|test|qa)\b/i.test(name.trim()) || /\b(test|demo) school\b/i.test(name)
    : false;
}

/** Dedupe by normalised email; sources merge, first school name wins. */
export function buildCandidates(rows: CandidateRow[]): {
  candidates: SyncCandidate[];
  excludedInvalid: number;
} {
  const byEmail = new Map<string, SyncCandidate>();
  let excludedInvalid = 0;
  for (const row of rows) {
    if (!isSyncableEmail(row.email)) {
      excludedInvalid += 1;
      continue;
    }
    const email = row.email.trim().toLowerCase();
    const existing = byEmail.get(email);
    if (existing) {
      existing.sources.add(row.source);
    } else {
      byEmail.set(email, {
        email,
        firstName: row.firstName.trim(),
        lastName: row.lastName.trim(),
        schoolName: row.schoolName,
        sources: new Set([row.source]),
      });
    }
  }
  return { candidates: [...byEmail.values()], excludedInvalid };
}

export function sourceProperty(c: SyncCandidate): string {
  return [...c.sources].sort().join("+");
}

export interface ResendContact {
  id: string;
  email: string;
  unsubscribed?: boolean;
}

export interface ResendClient {
  listContactProperties(): Promise<{ id: string; key: string }[]>;
  createContactProperty(key: string): Promise<void>;
  listSegments(): Promise<{ id: string; name: string }[]>;
  createSegment(name: string): Promise<{ id: string; name: string }>;
  listContacts(): Promise<ResendContact[]>;
  createContact(input: {
    email: string;
    first_name: string;
    last_name: string;
    unsubscribed: false;
    properties: Record<string, string>;
    segments: { id: string }[];
  }): Promise<void>;
  updateContact(
    id: string,
    input: {
      first_name: string;
      last_name: string;
      properties: Record<string, string>;
    },
  ): Promise<void>;
  addToSegment(contactId: string, segmentId: string): Promise<void>;
}

export class ResendApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(code);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry 429s honouring retry-after (capped), else exponential backoff. */
export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  attempts = 4,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      const retryable =
        err instanceof ResendApiError && err.status === 429 && attempt < attempts;
      if (!retryable) throw err;
      const wait = Math.min(
        (err as ResendApiError).retryAfterMs ?? 500 * 2 ** (attempt - 1),
        10_000,
      );
      await sleep(wait);
    }
  }
}

class HttpResendClient implements ResendClient {
  constructor(private readonly key: string) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return withRateLimitRetry(() => this.callOnce<T>(method, path, body));
  }

  private async callOnce<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`https://api.resend.com${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.key}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ResendApiError("RESEND_NO_ANSWER", 0);
    }
    const data = (await res.json().catch(() => ({}))) as {
      data?: T;
      name?: string;
      message?: string;
    };
    if (!res.ok) {
      const name = data.name ?? "";
      const code =
        name === "restricted_api_key" || res.status === 401
          ? "RESEND_RESTRICTED_KEY"
          : name === "rate_limit_exceeded" || res.status === 429
            ? "RESEND_RATE_LIMITED"
            : `RESEND_HTTP_${res.status}`;
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new ResendApiError(
        code,
        res.status,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
      );
    }
    return (data.data ?? data) as T;
  }

  async listContactProperties() {
    return this.call<{ id: string; key: string }[]>("GET", "/contact-properties");
  }
  async createContactProperty(key: string) {
    await this.call("POST", "/contact-properties", { key, type: "string" });
  }
  async listSegments() {
    return this.call<{ id: string; name: string }[]>("GET", "/segments");
  }
  async createSegment(name: string) {
    return this.call<{ id: string; name: string }>("POST", "/segments", { name });
  }
  async listContacts(): Promise<ResendContact[]> {
    const all: ResendContact[] = [];
    let after: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const q = new URLSearchParams({ limit: "100" });
      if (after) q.set("after", after);
      const res = await fetch(`https://api.resend.com/contacts?${q}`, {
        headers: { Authorization: `Bearer ${this.key}` },
      }).catch(() => null);
      if (!res) throw new ResendApiError("RESEND_NO_ANSWER", 0);
      const data = (await res.json().catch(() => ({}))) as {
        data?: ResendContact[];
        has_more?: boolean;
        name?: string;
      };
      if (!res.ok) {
        const retryAfter = Number(res.headers.get("retry-after"));
        throw new ResendApiError(
          data.name === "restricted_api_key" || res.status === 401
            ? "RESEND_RESTRICTED_KEY"
            : res.status === 429
              ? "RESEND_RATE_LIMITED"
              : `RESEND_HTTP_${res.status}`,
          res.status,
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
        );
      }
      const rows = data.data ?? [];
      all.push(...rows);
      if (!data.has_more || rows.length === 0) break;
      after = rows[rows.length - 1]?.id;
    }
    return all;
  }
  async createContact(input: Parameters<ResendClient["createContact"]>[0]) {
    await this.call("POST", "/contacts", input);
  }
  async updateContact(id: string, input: Parameters<ResendClient["updateContact"]>[1]) {
    // Deliberately no `unsubscribed` field: Resend keeps the current value.
    await this.call("PATCH", `/contacts/${encodeURIComponent(id)}`, input);
  }
  async addToSegment(contactId: string, segmentId: string) {
    await this.call(
      "POST",
      `/contacts/${encodeURIComponent(contactId)}/segments/${encodeURIComponent(segmentId)}`,
    );
  }
}

export async function syncCandidates(
  candidates: SyncCandidate[],
  client: ResendClient,
): Promise<{ created: number; updated: number; segmentAdds: number; failed: number }> {
  // Contact properties must exist before create/update references them;
  // Resend rejects unknown property keys. Ensure source + school_name.
  const properties = await client.listContactProperties();
  const propertyKeys = new Set(properties.map((p) => p.key));
  for (const key of ["source", "school_name"]) {
    if (!propertyKeys.has(key)) await client.createContactProperty(key);
  }
  const segments = await client.listSegments();
  const segmentId = new Map(segments.map((s) => [s.name, s.id]));
  for (const name of Object.values(RESEND_SEGMENTS)) {
    if (!segmentId.has(name)) {
      const created = await client.createSegment(name);
      segmentId.set(name, created.id);
    }
  }
  const existing = new Map(
    (await client.listContacts()).map((c) => [c.email.trim().toLowerCase(), c]),
  );

  let created = 0;
  let updated = 0;
  let segmentAdds = 0;
  let failed = 0;

  const wantedSegments = (c: SyncCandidate) => {
    const ids: string[] = [];
    if (c.sources.has("registered_school")) ids.push(segmentId.get(RESEND_SEGMENTS.registered)!);
    if (c.sources.has("setup_call")) ids.push(segmentId.get(RESEND_SEGMENTS.setupCall)!);
    return ids;
  };

  // Small concurrency: Resend rate-limits, and this is an operator action,
  // not a hot path.
  const queue = [...candidates];
  async function worker() {
    for (;;) {
      const c = queue.shift();
      if (!c) return;
      const properties = { source: sourceProperty(c), school_name: c.schoolName };
      try {
        const found = existing.get(c.email);
        if (!found) {
          await client.createContact({
            email: c.email,
            first_name: c.firstName,
            last_name: c.lastName,
            unsubscribed: false,
            properties,
            segments: wantedSegments(c).map((id) => ({ id })),
          });
          created += 1;
          segmentAdds += wantedSegments(c).length;
        } else {
          await client.updateContact(found.id, {
            first_name: c.firstName,
            last_name: c.lastName,
            properties,
          });
          updated += 1;
          for (const id of wantedSegments(c)) {
            await client.addToSegment(found.id, id);
            segmentAdds += 1;
          }
        }
      } catch {
        failed += 1;
      }
    }
  }
  await Promise.all(Array.from({ length: 2 }, () => worker()));
  return { created, updated, segmentAdds, failed };
}

@Injectable()
export class ResendSyncService {
  private readonly logger = new Logger(ResendSyncService.name);
  private readonly key: string | null;

  constructor(config: ConfigService) {
    const key = config.get<string>("RESEND_API_KEY");
    this.key =
      key && !key.includes("placeholder") && !key.includes("not_used_in_ci")
        ? key
        : null;
  }

  private async collect() {
    const schools = await basePrisma.school.findMany({
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        suspendedAt: true,
        isInternalTestSchool: true,
      },
      take: 5000,
    });

    const rows: CandidateRow[] = [];
    let schoolsExcluded = 0;
    let excludedOptedOut = 0;

    for (const school of schools) {
      if (
        school.isInternalTestSchool ||
        school.suspendedAt ||
        school.status === "SUSPENDED" ||
        school.status === "ARCHIVED" ||
        isTestSchool(school.slug, school.name)
      ) {
        schoolsExcluded += 1;
        continue;
      }
      // Per-school tenant reads, the onboarding-call platform pattern: no
      // cross-tenant SECURITY DEFINER function needed for owner/booker rows.
      const found = await withTenant(school.id, async (db) => {
        const pref = await db.notificationPreference.findUnique({
          where: { schoolId: school.id },
          select: { emailEnabled: true },
        });
        if (pref && !pref.emailEnabled) return { optedOut: true, rows: [] as CandidateRow[] };
        const owners = await db.user.findMany({
          where: {
            isActive: true,
            archivedAt: null,
            email: { not: null },
            roles: { some: { role: { key: "owner" } } },
          },
          select: { email: true, firstName: true, lastName: true },
        });
        const suppressions = await db.emailSuppression.findMany({
          select: { email: true },
        });
        const suppressed = new Set(
          suppressions.map((x) => x.email.trim().toLowerCase()),
        );
        const bookings = await db.onboardingCallBooking.findMany({
          select: { bookedBy: true },
          distinct: ["bookedBy"],
          take: 100,
        });
        const bookers = bookings.length
          ? await db.user.findMany({
              where: {
                id: { in: bookings.map((b) => b.bookedBy) },
                isActive: true,
                archivedAt: null,
                email: { not: null },
              },
              select: { email: true, firstName: true, lastName: true },
            })
          : [];
        return {
          optedOut: false,
          rows: [
            ...owners
              .filter((u) => !suppressed.has((u.email ?? "").trim().toLowerCase()))
              .map((u) => ({ ...u, schoolName: school.name, source: "registered_school" as const })),
            ...bookers
              .filter((u) => !suppressed.has((u.email ?? "").trim().toLowerCase()))
              .map((u) => ({ ...u, schoolName: school.name, source: "setup_call" as const })),
          ],
        };
      });
      if (found.optedOut) {
        excludedOptedOut += 1;
        schoolsExcluded += 1;
        continue;
      }
      rows.push(...found.rows);
    }

    const { candidates, excludedInvalid } = buildCandidates(rows);
    return {
      candidates,
      schoolsScanned: schools.length,
      schoolsExcluded,
      excludedOptedOut,
      excludedInvalid,
      ownerContacts: candidates.filter((c) => c.sources.has("registered_school")).length,
      setupCallContacts: candidates.filter((c) => c.sources.has("setup_call")).length,
    };
  }

  async run(
    admin: PlatformAdminContext,
    ipAddress: string | null,
    dryRun: boolean,
  ): Promise<PlatformAdminResendSyncResult> {
    const collected = await this.collect();
    const base: PlatformAdminResendSyncResult = {
      dryRun,
      schoolsScanned: collected.schoolsScanned,
      schoolsExcluded: collected.schoolsExcluded,
      ownerContacts: collected.ownerContacts,
      setupCallContacts: collected.setupCallContacts,
      contacts: collected.candidates.length,
      excludedTestOrInvalid: collected.excludedInvalid,
      excludedOptedOut: collected.excludedOptedOut,
      existingInResend: null,
      newToResend: null,
      unsubscribedPreserved: null,
      resendConfigured: this.key !== null,
      resendError: this.key ? null : "RESEND_NOT_CONFIGURED",
      created: 0,
      updated: 0,
      segmentAdds: 0,
      failed: 0,
      segments: Object.values(RESEND_SEGMENTS),
    };

    if (!this.key) {
      if (!dryRun) {
        throw new InternalError(
          "RESEND_API_KEY is not configured on this server, so contacts cannot sync.",
        );
      }
      await this.audit(admin, ipAddress, base);
      return base;
    }

    const client = new HttpResendClient(this.key);
    try {
      const existing = await client.listContacts();
      const byEmail = new Map(existing.map((c) => [c.email.trim().toLowerCase(), c]));
      const present = collected.candidates.filter((c) => byEmail.has(c.email));
      base.existingInResend = present.length;
      base.newToResend = collected.candidates.length - present.length;
      base.unsubscribedPreserved = present.filter(
        (c) => byEmail.get(c.email)?.unsubscribed,
      ).length;
    } catch (err) {
      base.resendError = err instanceof ResendApiError ? err.code : "RESEND_NO_ANSWER";
      if (!dryRun) {
        await this.audit(admin, ipAddress, base);
        throw new InternalError(
          base.resendError === "RESEND_RESTRICTED_KEY"
            ? "The Resend API key on this server is send-only. Contacts sync needs a full-access Resend key in RESEND_API_KEY."
            : "Resend could not be reached, so no contacts were synced. Try again in a moment.",
        );
      }
      await this.audit(admin, ipAddress, base);
      return base;
    }

    if (!dryRun) {
      let outcome;
      try {
        outcome = await syncCandidates(collected.candidates, client);
      } catch (err) {
        // Setup failures (segments/properties) must surface as an actionable
        // message + code, never a generic 500.
        base.resendError =
          err instanceof ResendApiError ? err.code : "RESEND_NO_ANSWER";
        await this.audit(admin, ipAddress, base);
        throw new InternalError(
          base.resendError === "RESEND_RESTRICTED_KEY"
            ? "The Resend API key on this server is send-only. Contacts sync needs a full-access Resend key in RESEND_API_KEY."
            : base.resendError === "RESEND_RATE_LIMITED"
              ? "Resend rate-limited the sync. Wait a minute and tap Sync again; already-synced contacts are not duplicated."
              : `Resend refused the sync setup (${base.resendError}). No contacts were changed; check the Resend plan/segment limits and try again.`,
        );
      }
      Object.assign(base, outcome);
      this.logger.log(
        `Resend sync: ${base.contacts} contacts, ${base.created} created, ${base.updated} updated, ${base.failed} failed`,
      );
    }
    await this.audit(admin, ipAddress, base);
    return base;
  }

  private async audit(
    admin: PlatformAdminContext,
    ipAddress: string | null,
    result: PlatformAdminResendSyncResult,
  ) {
    await basePrisma.auditLog.create({
      data: {
        schoolId: null,
        userId: admin.userId,
        action: result.dryRun
          ? "platform_admin.resend-sync.dry-run"
          : "platform_admin.resend-sync.sync",
        entityType: "resend_audience",
        ipAddress,
        metadata: { ...result },
      },
    });
  }
}
