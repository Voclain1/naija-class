import { Injectable } from "@nestjs/common";

import { withTenant } from "@school-kit/db";
import type { MessagingStaffDto, SetMessagingRolesInput } from "@school-kit/types";

import type { AuthContext } from "../../common/auth/auth-context.js";
import { assertUserActiveAndHasOneOf } from "../../common/auth/role-check.js";
import { setAppointmentRoles } from "../staff/appointment-roles.js";

// Phase 9 / CP8.1 — Settings → Messaging (docs/modules/phase-9.md §17.8): the
// admin appoints the Principal(s), Head teacher(s) and Inbox officers. Each is
// an EXTRA role on a member of staff who keeps their own, admins included (a
// principal is often an admin). Appointing and removing are audited.

const MESSAGE_SETTINGS_ROLES = ["owner", "admin"] as const;

const ROLE_NAMES: Record<string, string> = {
  owner: "Owner",
  admin: "Admin",
  teacher: "Teacher",
  bursar: "Bursar",
  health_officer: "Health officer",
  librarian: "Librarian",
  house_master: "House master",
  storekeeper: "Storekeeper",
  admission_officer: "Admissions officer",
  vice_principal: "Vice Principal",
  assistant_head_teacher: "Assistant Head Teacher",
  hod_coordinator: "HOD / Level Coordinator",
  exam_officer: "Exam Officer",
  guidance_counsellor: "Guidance Counsellor",
  secretary: "Secretary / Admin Officer",
};

const APPOINTED = ["principal", "head_teacher", "inbox_officer"] as const;

interface RequestContext {
  ipAddress: string | null;
}

@Injectable()
export class MessagesSettingsService {
  /** Active staff, with what each is appointed to. */
  async staff(authCtx: AuthContext): Promise<MessagingStaffDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_SETTINGS_ROLES);
    return withTenant(authCtx.schoolId, async (db) => {
      const users = await db.user.findMany({
        where: { schoolId: authCtx.schoolId, isActive: true, roles: { some: {} } },
        select: { id: true, firstName: true, lastName: true, roles: { select: { role: { select: { key: true } } } } },
        orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      });
      return users.map((u) => {
        const keys = u.roles.map((r) => r.role.key);
        return {
          id: u.id,
          name: `${u.firstName} ${u.lastName}`.trim(),
          roles: keys.filter((k) => !(APPOINTED as readonly string[]).includes(k)).map((k) => ROLE_NAMES[k] ?? k),
          principal: keys.includes("principal"),
          headTeacher: keys.includes("head_teacher"),
          inboxOfficer: keys.includes("inbox_officer"),
        };
      });
    });
  }

  /** Appoints exactly these staff to each role; removes it from the rest.
   *  Governed by the staff authority matrix (appointment-roles.ts): an
   *  admin cannot appoint/remove an owner, another admin, or themselves. */
  async setRoles(authCtx: AuthContext, input: SetMessagingRolesInput, req: RequestContext): Promise<MessagingStaffDto[]> {
    await assertUserActiveAndHasOneOf(authCtx, MESSAGE_SETTINGS_ROLES);
    await withTenant(authCtx.schoolId, async (db) => {
      const changes = await setAppointmentRoles(db, {
        schoolId: authCtx.schoolId,
        actorId: authCtx.userId,
        wanted: new Map([
          ["principal", new Set(input.principalIds)],
          ["head_teacher", new Set(input.headTeacherIds)],
          ["inbox_officer", new Set(input.inboxOfficerIds)],
        ]),
        validationMessage: "Choose active members of staff.",
      });
      for (const change of changes) {
        await db.auditLog.create({
          data: {
            schoolId: authCtx.schoolId,
            userId: authCtx.userId,
            action: change.action === "grant" ? "messages.role.grant" : "messages.role.remove",
            entityType: "user",
            entityId: change.userId,
            ipAddress: req.ipAddress,
            metadata: { role: change.roleKey, rolesBefore: change.rolesBefore, rolesAfter: change.rolesAfter },
          },
        });
      }
    });
    return this.staff(authCtx);
  }
}
