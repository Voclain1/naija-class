import { Injectable, Logger } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { withTenant } from "@school-kit/db";
import type { PresenceEventDto } from "@school-kit/types";

import { NotificationDispatchService } from "../notifications/notification-dispatch.service.js";
import { gateNoticeCurrent } from "./presence-notice.js";

@Injectable()
export class PresenceNotificationService {
  private readonly logger = new Logger(PresenceNotificationService.name);

  constructor(private readonly modules: ModuleRef) {}

  async notify(schoolId: string, result: { event: PresenceEventDto; replayed: boolean }) {
    const event = result.event;
    if (result.replayed || event.holderKind !== "STUDENT" || event.outcome !== "RECORDED" ||
        process.env.SMART_ATTENDANCE_NOTIFICATIONS !== "true") return;
    try {
      const guardians = await withTenant(schoolId, async (db) => {
        if (!(await gateNoticeCurrent(db, schoolId, event.id))) return [];
        return db.studentGuardian.findMany({ where: { schoolId, studentId: event.holderId }, select: { guardianId: true } });
      });
      if (!guardians.length) return;
      const dispatch = this.modules.get(NotificationDispatchService, { strict: false });
      for (const { guardianId } of guardians) {
        await dispatch.notifyOfEvent({
          schoolId, principal: { type: "GUARDIAN", guardianId }, eventType: "presence.gate", eventId: event.id,
          title: "SchoolKit", body: event.action === "IN" ? "A child checked in at school." : "A child checked out at school.",
          delayMs: 60_000, verify: { kind: "guardian-gate-presence", guardianId, eventId: event.id },
        });
      }
    } catch {
      // Notification handoff cannot turn a committed visit into an API failure.
      this.logger.warn("Gate presence notification could not be handed off.");
    }
  }
}
