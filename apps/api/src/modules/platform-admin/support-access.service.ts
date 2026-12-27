import * as crypto from "node:crypto";
import { Injectable } from "@nestjs/common";
import { basePrisma, withTenant } from "@school-kit/db";
import { ForbiddenError, NotFoundError, type PlatformSupportAccessResponse } from "@school-kit/types";
import type { PlatformAdminContext } from "../../common/auth/platform-admin-context";
import { EmailService } from "../../common/email/email.service";

export const SUPPORT_ACCESS_TTL_MS = 60 * 60 * 1000;

@Injectable()
export class SupportAccessService {
  constructor(private readonly email: EmailService) {}

  async enter(admin: PlatformAdminContext, schoolId: string, reason: string, ctx: { ipAddress: string | null; userAgent: string | null }): Promise<PlatformSupportAccessResponse> {
    const school = await basePrisma.school.findUnique({ where: { id: schoolId }, select: { id: true, name: true, slug: true, suspendedAt: true } });
    if (!school) throw new NotFoundError("School not found.");
    if (school.suspendedAt) throw new ForbiddenError("School is suspended; support access is refused.");
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = new Date(Date.now() + SUPPORT_ACCESS_TTL_MS);
    // One live support session per admin+school: entering again revokes the old.
    const session = await withTenant(schoolId, async (db) => {
      await db.platformSupportSession.updateMany({
        where: { schoolId, platformAdminUserId: admin.userId, revokedAt: null },
        data: { revokedAt: new Date(), revokeReason: "superseded" },
      });
      const s = await db.platformSupportSession.create({
        data: { schoolId, platformAdminUserId: admin.userId, tokenHash, scope: "SETUP", reason, expiresAt, ipAddress: ctx.ipAddress, userAgent: ctx.userAgent },
      });
      await db.auditLog.create({ data: { schoolId, userId: admin.userId, action: "platform_support.enter", entityType: "platform_support_session", entityId: s.id, ipAddress: ctx.ipAddress, metadata: { scope: "SETUP", reason, expiresAt: expiresAt.toISOString() } } });
      return s;
    });
    await basePrisma.auditLog.create({ data: { schoolId: null, userId: admin.userId, action: "platform_admin.support-access.enter", entityType: "school", entityId: schoolId, ipAddress: ctx.ipAddress, metadata: { supportSessionId: session.id, scope: "SETUP", reason } } });
    const ownerNotified = await this.notifyOwner(schoolId, school.name, reason, expiresAt);
    return { token: rawToken, supportSessionId: session.id, schoolId, schoolName: school.name, schoolSlug: school.slug, scope: "SETUP", expiresAt: expiresAt.toISOString(), ownerNotified };
  }

  async exit(supportSessionId: string, schoolId: string, userId: string): Promise<void> {
    await withTenant(schoolId, async (db) => {
      await db.platformSupportSession.updateMany({ where: { id: supportSessionId, schoolId, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: "exit" } });
      await db.auditLog.create({ data: { schoolId, userId, action: "platform_support.exit", entityType: "platform_support_session", entityId: supportSessionId, metadata: { scope: "SETUP" } } });
    });
  }

  async revoke(admin: PlatformAdminContext, schoolId: string, supportSessionId: string): Promise<void> {
    await withTenant(schoolId, async (db) => {
      const r = await db.platformSupportSession.updateMany({ where: { id: supportSessionId, schoolId, revokedAt: null }, data: { revokedAt: new Date(), revokeReason: "revoked_by_platform_admin" } });
      if (r.count === 0) throw new NotFoundError("Live support session not found.");
      await db.auditLog.create({ data: { schoolId, userId: admin.userId, action: "platform_support.revoke", entityType: "platform_support_session", entityId: supportSessionId, metadata: { scope: "SETUP" } } });
    });
  }

  private async notifyOwner(schoolId: string, schoolName: string, reason: string, expiresAt: Date): Promise<boolean> {
    try {
      const owners = await withTenant(schoolId, (db) => db.user.findMany({
        where: { schoolId, isActive: true, roles: { some: { role: { key: "owner" } } } },
        select: { email: true },
      }));
      let sent = false;
      for (const o of owners) {
        if (!o.email) continue;
        const r = await this.email.sendWithOutcome({
          to: o.email, purpose: "platform-support-access",
          subject: `SchoolKit support access started for ${schoolName}`,
          html: `<p>SchoolKit support has entered <strong>${escapeHtml(schoolName)}</strong> for guided setup.</p><p>Reason: ${escapeHtml(reason)}</p><p>Access is setup-only (school profile, classes, terms, fee catalogue and student CSV import — no guardian, health, payroll, payment or role records) and expires at ${expiresAt.toISOString()}.</p><p>Every action is recorded in your school audit log. Reply to this email if you did not expect this.</p>`,
        });
        if (r.status === "ACCEPTED") sent = true;
      }
      return sent;
    } catch { return false; }
  }
}
function escapeHtml(s: string): string { return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)); }
