import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { basePrisma, withTenant } from "@school-kit/db";
import { EmailService } from "../../common/email/email.service.js";
import { staffSiteUrl } from "../../common/school-site-url.js";
import { ownerContact } from "../activation/activation.service.js";

// Phase B pioneer expiry reminders: 30 / 14 / 7 days before the free term
// ends, and on expiry. Default OFF (PIONEER_REMINDERS_ENABLED=true to arm)
// so merging this PR sends nothing to schools until the operator enables it
// after the grandfather list is marked. Deduped by tenant audit row per
// threshold + end date; re-marking with a new end date re-arms.
export const PIONEER_REMINDER_THRESHOLDS = [30, 14, 7, 0] as const;
export function pioneerReminderDue(endsAt: Date, now: Date): number | null {
  const days = Math.ceil((endsAt.getTime() - now.getTime()) / 86_400_000);
  for (const t of PIONEER_REMINDER_THRESHOLDS) if (days === t || (t === 0 && days <= 0 && days >= -1)) return t;
  return null;
}
@Injectable()
export class PioneerRemindersService {
  private readonly logger = new Logger(PioneerRemindersService.name);
  constructor(private readonly email: EmailService) {}
  @Cron("17 7 * * *")
  async cron(): Promise<void> {
    if (process.env.PIONEER_REMINDERS_ENABLED !== "true") return;
    try { const n = await this.sendDue(); if (n) this.logger.log(`Pioneer reminders sent ${n}`); }
    catch (e) { this.logger.error(`Pioneer reminders failed: ${e instanceof Error ? e.message : String(e)}`); }
  }
  async sendDue(now = new Date(), schoolIds?: string[]): Promise<number> {
    if (!this.email.isConfigured) return 0;
    const schools = await basePrisma.school.findMany({
      where: { pioneerGrantedAt: { not: null }, pioneerEndsAt: { not: null }, suspendedAt: null,
        ...(schoolIds?.length ? { id: { in: schoolIds } } : {}) },
      select: { id: true, name: true, slug: true, pioneerEndsAt: true, pioneerLockedPlan: true, pioneerLockedPricePerTermKobo: true },
    });
    let sent = 0;
    for (const s of schools) {
      const threshold = pioneerReminderDue(s.pioneerEndsAt!, now);
      if (threshold === null) continue;
      const done = await withTenant(s.id, async (db) => {
        const prior = await db.auditLog.findFirst({ where: { schoolId: s.id, action: "pioneer.reminder.sent" },
          orderBy: { createdAt: "desc" }, select: { metadata: true } });
        const m = prior?.metadata as { thresholdDays?: number; pioneerEndsAt?: string } | null;
        if (m?.thresholdDays === threshold && m?.pioneerEndsAt === s.pioneerEndsAt!.toISOString()) return false;
        const owner = await ownerContact(db);
        if (!owner?.email) return false;
        const end = s.pioneerEndsAt!.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric" });
        const locked = s.pioneerLockedPricePerTermKobo != null
          ? ` Your locked Pioneer price is ₦${(s.pioneerLockedPricePerTermKobo / 100).toLocaleString("en-NG")} per term${s.pioneerLockedPlan ? ` (${s.pioneerLockedPlan})` : ""}, honoured even if prices change.` : "";
        const when = threshold === 0 ? "has ended" : `ends in ${threshold} days, on ${end}`;
        const outcome = await this.email.sendWithOutcome({
          to: owner.email, replyTo: "hello@schoolkit.ng", purpose: "pioneer-reminder",
          subject: threshold === 0 ? "Your SchoolKit Pioneer period has ended" : `Your SchoolKit Pioneer period ends in ${threshold} days`,
          html: `<p>Hello ${owner.firstName ?? "there"},</p><p>Your school's Pioneer free term ${when}.${locked}</p><p>See your plan and status: <a href="${staffSiteUrl(s.slug, "/settings/plan")}">Settings → Plan</a>. Reply to this email or message us on WhatsApp to continue on a paid plan. Your school data stays as it is either way.</p><p>SchoolKit</p>`,
          idempotencyKey: `pioneer-reminder:${s.id}:${threshold}:${s.pioneerEndsAt!.toISOString()}`,
        });
        await db.auditLog.create({ data: { schoolId: s.id, userId: null, action: "pioneer.reminder.sent",
          entityType: "school", entityId: s.id,
          metadata: { thresholdDays: threshold, pioneerEndsAt: s.pioneerEndsAt!.toISOString(), outcome: outcome.status } } });
        return outcome.status === "ACCEPTED";
      });
      if (done) sent++;
    }
    return sent;
  }
}
