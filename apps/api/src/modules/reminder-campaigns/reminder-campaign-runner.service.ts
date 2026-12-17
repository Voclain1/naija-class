import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { basePrisma, withTenant } from "@school-kit/db";

import { ReminderCampaignsService } from "./reminder-campaigns.service";

// Continues RUNNING fee reminder campaigns (docs/modules/reminder-campaigns.md)
// after a restart, a lost in-process worker or a quiet-hours hold. Every two
// minutes, a bounded number of batches per campaign.
//
// Discovery: schools whose stored reminder-campaigns switch is on, plus any
// school flagged reminder_work_pending. The flag (set in the transaction that
// queues/confirms/resumes a campaign) is what makes legacy-queued reminders
// recoverable: POST /finance/debtors/remind is not behind the switch, and
// reminder_campaigns is FORCE RLS, so a cross-tenant listing cannot read it
// directly. The flag is cleared here once no campaign is RUNNING, under the
// school row lock the queueing transaction also holds, so a concurrent queue
// cannot be cleared away. Each school's campaigns are then read under its
// own GUC, and the worker itself re-checks the switch (reviewed campaigns),
// the platform override and the confirmer's access before every batch.
@Injectable()
export class ReminderCampaignRunnerService {
  private readonly logger = new Logger(ReminderCampaignRunnerService.name);
  private running = false;

  constructor(private readonly campaigns: ReminderCampaignsService) {}

  @Cron("*/2 * * * *")
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.runOnce();
    } catch {
      this.logger.error("Reminder campaign runner failed; details omitted.");
    } finally {
      this.running = false;
    }
  }

  async runOnce(opts: { now?: () => Date; maxBatches?: number } = {}): Promise<number> {
    const schools = await basePrisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM schools
       WHERE feature_switches ->> 'reminder-campaigns' = 'true' OR reminder_work_pending`;
    let processed = 0;
    const dueAt = (opts.now ?? (() => new Date()))();
    for (const { id: schoolId } of schools) {
      const running = await withTenant(schoolId, (db) =>
        db.reminderCampaign.findMany({ where: {
          schoolId, status: "RUNNING", OR: [{ scheduledFor: null }, { scheduledFor: { lte: dueAt } }],
        }, select: { id: true }, orderBy: { createdAt: "asc" } }),
      );
      for (const c of running) {
        try {
          await this.campaigns.processCampaign(schoolId, c.id, { now: opts.now, maxBatches: opts.maxBatches ?? 20 });
          processed += 1;
        } catch {
          this.logger.error(`Reminder campaign ${c.id} batch failed; details omitted.`);
        }
      }
      await this.clearWorkPendingIfIdle(schoolId);
    }
    return processed;
  }

  /**
   * Clears reminder_work_pending when nothing is RUNNING. The school row is
   * locked FOR UPDATE first -- the same lock queue/confirm/resume hold while
   * setting the flag -- so the count and the clear cannot interleave with a
   * queue that is about to commit. A scheduled or quiet-held campaign is
   * still RUNNING, so its school stays flagged and is revisited.
   */
  private async clearWorkPendingIfIdle(schoolId: string): Promise<void> {
    try {
      await withTenant(schoolId, async (db) => {
        await db.$executeRaw`SELECT id FROM schools WHERE id = ${schoolId} FOR UPDATE`;
        const open = await db.reminderCampaign.count({ where: { schoolId, status: "RUNNING" } });
        if (open === 0) {
          await db.$executeRaw`UPDATE schools SET reminder_work_pending = false WHERE id = ${schoolId}`;
        }
      }, { label: "reminder-campaign-runner-clear" });
    } catch {
      this.logger.error(`Reminder campaign runner could not clear the work flag for school ${schoolId}; details omitted.`);
    }
  }
}
