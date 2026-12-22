import { SYSTEM_ROLE_SEEDS } from "@school-kit/db";
import {
  DEPUTY_OVERSIGHT_PERMISSIONS,
  INVITE_APPOINTMENT_ROLE_KEYS,
  INVITE_OVERSIGHT_APPOINTMENT_ROLE_KEYS,
  MAX_INVITE_APPOINTMENT_ROLES,
  SCHOOL_OVERSIGHT_PERMISSIONS,
  STAFF_ROLE_KEYS,
  inviteAdminSchema,
  validateInviteAppointmentRoleKeys,
} from "@school-kit/types";
import { describe, expect, it } from "vitest";

import {
  actorTier,
  classifyRole,
  coversAll,
  deriveCapabilities,
  deriveLifecycle,
  lifecycleDenial,
  manageDenial,
  resolveRoleChange,
  unionPermissions,
  type PolicyActor,
  type PolicyTarget,
  type RoleDefinition,
} from "./staff-authority";

// The authority matrix, exhaustively and without a database. Role definitions
// are the REAL seeds, so a change to what a role holds that breaks a delegation
// rule fails here.

const defs = new Map<string, RoleDefinition>(
  SYSTEM_ROLE_SEEDS.map((r) => [r.key, { key: r.key, permissions: [...r.permissions] }]),
);

function actor(id: string, roleKeys: string[]): PolicyActor {
  return { id, roleKeys, permissions: unionPermissions(roleKeys.map((k) => defs.get(k)!)) };
}
function target(id: string, roleKeys: string[], lifecycle: PolicyTarget["lifecycle"] = "ACTIVE"): PolicyTarget {
  return { id, roleKeys, lifecycle };
}
const owner = actor("owner-1", ["owner"]);
const admin = actor("admin-1", ["admin"]);
const teacher = actor("teacher-1", ["teacher"]);

describe("every seeded role is known to the staff vocabulary", () => {
  it("STAFF_ROLE_KEYS matches the system role seeds", () => {
    expect([...STAFF_ROLE_KEYS].sort()).toEqual(SYSTEM_ROLE_SEEDS.map((r) => r.key).sort());
  });
});

describe("actorTier / classifyRole", () => {
  it("ranks owner above admin above everyone", () => {
    expect(actorTier(["owner", "teacher"])).toBe("OWNER");
    expect(actorTier(["admin", "teacher"])).toBe("ADMIN");
    expect(actorTier(["principal", "teacher"])).toBe("NONE");
  });
  it("separates protected, base and appointment roles", () => {
    expect(classifyRole("owner")).toBe("PROTECTED");
    expect(classifyRole("teacher")).toBe("BASE");
    expect(classifyRole("principal")).toBe("APPOINTMENT");
    expect(classifyRole("vice_principal")).toBe("APPOINTMENT");
    for (const k of ["assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor"]) expect(classifyRole(k), k).toBe("APPOINTMENT");
    expect(classifyRole("secretary")).toBe("BASE");
  });
  it("class-teacher status is not a role, so it can never confer one", () => {
    expect(STAFF_ROLE_KEYS).not.toContain("class_teacher");
  });
});

describe("manageDenial", () => {
  it("allows owner → teacher and admin → teacher", () => {
    expect(manageDenial(owner, target("t", ["teacher"]))).toBeNull();
    expect(manageDenial(admin, target("t", ["teacher"]))).toBeNull();
  });
  it("refuses self-management, for owner and admin alike", () => {
    expect(manageDenial(owner, target("owner-1", ["owner"]))).toBe("SELF");
    expect(manageDenial(admin, target("admin-1", ["admin"]))).toBe("SELF");
  });
  it("protects every owner, including from another owner", () => {
    expect(manageDenial(admin, target("o", ["owner"]))).toBe("PROTECTED_OWNER");
    expect(manageDenial(owner, target("o2", ["owner"]))).toBe("PROTECTED_OWNER");
  });
  it("reserves administrators for owners", () => {
    expect(manageDenial(admin, target("a2", ["admin"]))).toBe("ADMIN_OWNER_ONLY");
    expect(manageDenial(owner, target("a2", ["admin"]))).toBeNull();
  });
  it("gives non-admin staff no authority", () => {
    expect(manageDenial(teacher, target("t2", ["teacher"]))).toBe("NO_AUTHORITY");
    expect(manageDenial(actor("p", ["principal", "teacher"]), target("t2", ["teacher"]))).toBe("NO_AUTHORITY");
  });
  it("a person holding admin AND teacher is still protected as an admin", () => {
    expect(manageDenial(admin, target("x", ["teacher", "admin"]))).toBe("ADMIN_OWNER_ONLY");
  });
});

describe("resolveRoleChange", () => {
  const call = (a: PolicyActor, t: PolicyTarget, add: string[], remove: string[]) =>
    resolveRoleChange({ actor: a, target: t, add, remove, defs });

  it("owner adds a secondary role", () => {
    const r = call(owner, target("t", ["teacher"]), ["admission_officer"], []);
    expect(r.denial).toBeNull();
    expect(r.resulting.sort()).toEqual(["admission_officer", "teacher"]);
  });
  it("swaps a base role", () => {
    const r = call(admin, target("t", ["bursar"]), ["teacher"], ["bursar"]);
    expect(r.denial).toBeNull();
    expect(r.resulting).toEqual(["teacher"]);
  });
  it("supports the combinations the brief names", () => {
    expect(call(admin, target("t", ["teacher"]), ["admission_officer"], []).denial).toBeNull();
    expect(call(admin, target("t", ["teacher"]), ["principal"], []).denial).toBeNull();
    expect(call(admin, target("t", ["teacher"]), ["head_teacher"], []).denial).toBeNull();
    expect(call(admin, target("t", ["teacher"]), ["vice_principal"], []).denial).toBeNull();
    for (const k of ["assistant_head_teacher", "hod_coordinator", "exam_officer", "guidance_counsellor"]) expect(call(admin, target("t", ["teacher"]), [k], []).denial, k).toBeNull();
    expect(call(admin, target("t", ["librarian"]), ["teacher"], []).denial).toBeNull();
  });
  it("an administrator cannot grant admin, to someone else", () => {
    expect(call(admin, target("t", ["teacher"]), ["admin"], []).denial?.code).toBe("ADMIN_OWNER_ONLY");
  });
  it("an owner can grant and remove admin", () => {
    expect(call(owner, target("t", ["teacher"]), ["admin"], []).denial).toBeNull();
    expect(call(owner, target("a", ["admin", "teacher"]), [], ["admin"]).denial).toBeNull();
  });
  it("nobody grants or removes the owner role", () => {
    expect(call(owner, target("t", ["teacher"]), ["owner"], []).denial?.code).toBe("OWNER_ROLE_NOT_ASSIGNABLE");
    expect(call(owner, target("t", ["teacher", "owner"]), [], ["owner"]).denial?.code).toBe("PROTECTED_OWNER");
  });
  it("refuses self-escalation", () => {
    expect(call(admin, target("admin-1", ["admin"]), ["bursar"], []).denial?.code).toBe("SELF");
    expect(call(owner, target("owner-1", ["owner"]), [], ["owner"]).denial?.code).toBe("SELF");
  });
  it("refuses an unknown role key", () => {
    expect(call(owner, target("t", ["teacher"]), ["superuser"], []).denial?.code).toBe("UNKNOWN_ROLE");
  });
  it("leaves nobody without a main role, even when holding an appointment", () => {
    expect(call(admin, target("t", ["teacher", "principal"]), [], ["teacher"]).denial?.code).toBe("NO_BASE_ROLE");
    expect(call(admin, target("t", ["teacher"]), [], ["teacher"]).denial?.code).toBe("NO_BASE_ROLE");
  });
  it("reports a no-op as NO_CHANGE", () => {
    expect(call(admin, target("t", ["teacher"]), ["teacher"], []).denial?.code).toBe("NO_CHANGE");
    expect(call(admin, target("t", ["teacher"]), [], ["bursar"]).denial?.code).toBe("NO_CHANGE");
  });
  it("refuses changes to ended or archived staff", () => {
    expect(call(owner, target("t", ["teacher"], "ENDED"), ["bursar"], []).denial?.code).toBe("TARGET_NOT_ACTIVE_STAFF");
    expect(call(owner, target("t", ["teacher"], "ARCHIVED"), ["bursar"], []).denial?.code).toBe("TARGET_NOT_ACTIVE_STAFF");
  });
  it("applies the delegation ceiling per role and on the union", () => {
    // A synthetic administrator who lacks one permission a role carries.
    const limited: PolicyActor = { id: "lim", roleKeys: ["admin"], permissions: new Set(["user.read"]) };
    const r = call(limited, target("t", ["teacher"]), ["bursar"], []);
    expect(r.denial?.code).toBe("ROLE_NOT_DELEGABLE");
    expect(r.denial?.roleKeys).toEqual(["bursar"]);
    // And the same ceiling stops stripping a role the actor could not grant.
    expect(call(limited, target("t", ["bursar", "teacher"]), [], ["bursar"]).denial?.code).toBe("ROLE_NOT_DELEGABLE");
  });
  it("every non-owner, non-admin system role is delegable by the seeded admin", () => {
    // If this fails, a new role carries a permission admin lacks: decide on
    // purpose (docs/modules/staff-management-v2.md §3.2 rule 5) before shipping.
    const notDelegable = STAFF_ROLE_KEYS.filter(
      (k) => k !== "owner" && k !== "admin" && call(admin, target("t", ["teacher"]), [k], []).denial?.code === "ROLE_NOT_DELEGABLE",
    );
    expect(notDelegable).toEqual([]);
  });
});

describe("lifecycle", () => {
  it("derives states, with is_active as the enforcement signal", () => {
    const base = { isActive: true, employmentStatus: "ACTIVE" as const, archivedAt: null };
    expect(deriveLifecycle(base)).toBe("ACTIVE");
    expect(deriveLifecycle({ ...base, isActive: false })).toBe("SUSPENDED"); // legacy deactivation reads as suspended
    expect(deriveLifecycle({ ...base, isActive: false, employmentStatus: "ENDED" })).toBe("ENDED");
    expect(deriveLifecycle({ ...base, archivedAt: new Date() })).toBe("ARCHIVED");
  });
  it("permits only ACTIVE→SUSPENDED and SUSPENDED→ACTIVE in Stage A", () => {
    expect(lifecycleDenial(admin, target("t", ["teacher"], "ACTIVE"), "SUSPEND")).toBeNull();
    expect(lifecycleDenial(admin, target("t", ["teacher"], "SUSPENDED"), "SUSPEND")).toBe("WRONG_STATE");
    expect(lifecycleDenial(admin, target("t", ["teacher"], "SUSPENDED"), "REACTIVATE")).toBeNull();
    expect(lifecycleDenial(admin, target("t", ["teacher"], "ENDED"), "REACTIVATE")).toBe("WRONG_STATE");
    expect(lifecycleDenial(admin, target("t", ["teacher"], "ARCHIVED"), "REACTIVATE")).toBe("WRONG_STATE");
  });
  it("never lets an owner be suspended, even by an owner", () => {
    expect(lifecycleDenial(owner, target("o2", ["owner"]), "SUSPEND")).toBe("PROTECTED_OWNER");
  });
});

describe("deriveCapabilities", () => {
  it("tells an administrator what they may do to a teacher", () => {
    const c = deriveCapabilities({ actor: admin, target: target("t", ["teacher"]), defs });
    expect(c.changeRoles.allowed).toBe(true);
    expect(c.suspend).toMatchObject({ allowed: true, requiresReason: true, requiresReauthentication: true });
    expect(c.reactivate).toMatchObject({ allowed: false, reasonCode: "WRONG_STATE" });
    expect(c.assignableRoleKeys).not.toContain("owner");
    expect(c.assignableRoleKeys).not.toContain("admin");
    expect(c.assignableRoleKeys).toContain("teacher");
  });
  it("tells an owner they may grant admin", () => {
    expect(deriveCapabilities({ actor: owner, target: target("t", ["teacher"]), defs }).assignableRoleKeys).toContain("admin");
  });
  it("shows an owner as protected, and keeps profile edits open to owners only", () => {
    const byAdmin = deriveCapabilities({ actor: admin, target: target("o", ["owner"]), defs });
    expect(byAdmin.changeRoles).toMatchObject({ allowed: false, reasonCode: "PROTECTED_OWNER" });
    expect(byAdmin.updateProfile).toMatchObject({ allowed: false, reasonCode: "PROTECTED_OWNER" });
    const byOwner = deriveCapabilities({ actor: owner, target: target("o2", ["owner"]), defs });
    expect(byOwner.updateProfile.allowed).toBe(true);
    expect(byOwner.updateEmail.allowed).toBe(false);
    expect(byOwner.suspend.allowed).toBe(false);
  });
  it("gives yourself a profile edit but no access change", () => {
    const c = deriveCapabilities({ actor: admin, target: target("admin-1", ["admin"]), defs });
    expect(c.updateProfile.allowed).toBe(true);
    expect(c.changeRoles).toMatchObject({ allowed: false, reasonCode: "SELF" });
    expect(c.suspend).toMatchObject({ allowed: false, reasonCode: "SELF" });
  });
  it("refuses profile edits for archived staff, matching the PATCH lifecycle gate", () => {
    const archived = deriveCapabilities({ actor: admin, target: target("t", ["teacher"], "ARCHIVED"), defs });
    expect(archived.updateProfile).toMatchObject({ allowed: false, reasonCode: "WRONG_STATE" });
    const ended = deriveCapabilities({ actor: admin, target: target("t", ["teacher"], "ENDED"), defs });
    expect(ended.updateProfile.allowed).toBe(true);
  });
  it("gives non-admin staff nothing", () => {
    const c = deriveCapabilities({ actor: teacher, target: target("t2", ["teacher"]), defs });
    expect(c.changeRoles.allowed).toBe(false);
    expect(c.assignableRoleKeys).toEqual([]);
  });
});

describe("invite appointment keys (shared DTO/service/accept rules)", () => {
  it("every invite appointment is a seeded appointment role, secretary is not one", () => {
    for (const k of INVITE_APPOINTMENT_ROLE_KEYS) {
      expect(classifyRole(k), k).toBe("APPOINTMENT");
      expect(defs.has(k), k).toBe(true);
    }
    expect(INVITE_APPOINTMENT_ROLE_KEYS).not.toContain("secretary");
    expect(INVITE_OVERSIGHT_APPOINTMENT_ROLE_KEYS).toEqual([
      "principal",
      "head_teacher",
      "vice_principal",
      "assistant_head_teacher",
    ]);
  });

  it("accepts each appointment alone, and valid combinations up to the cap", () => {
    for (const k of INVITE_APPOINTMENT_ROLE_KEYS) {
      expect(validateInviteAppointmentRoleKeys([k]), k).toEqual({ ok: true, keys: [k] });
    }
    expect(validateInviteAppointmentRoleKeys([])).toEqual({ ok: true, keys: [] });
    expect(validateInviteAppointmentRoleKeys(undefined)).toEqual({ ok: true, keys: [] });
    // One oversight duty + specialist duties, at the cap.
    expect(
      validateInviteAppointmentRoleKeys(["vice_principal", "hod_coordinator", "exam_officer"]),
    ).toEqual({ ok: true, keys: ["vice_principal", "hod_coordinator", "exam_officer"] });
    expect(MAX_INVITE_APPOINTMENT_ROLES).toBe(3);
  });

  it("dedupes repeats instead of refusing or double-granting", () => {
    expect(validateInviteAppointmentRoleKeys(["exam_officer", "exam_officer"])).toEqual({
      ok: true,
      keys: ["exam_officer"],
    });
  });

  it("refuses unknown, base-role and over-cap appointments", () => {
    expect(validateInviteAppointmentRoleKeys(["superuser"])).toMatchObject({
      ok: false,
      code: "INVALID_APPOINTMENT_ROLE",
    });
    expect(validateInviteAppointmentRoleKeys(["secretary"])).toMatchObject({
      ok: false,
      code: "INVALID_APPOINTMENT_ROLE",
    });
    expect(
      validateInviteAppointmentRoleKeys([
        "hod_coordinator",
        "exam_officer",
        "guidance_counsellor",
        "vice_principal",
      ]),
    ).toMatchObject({ ok: false, code: "TOO_MANY_APPOINTMENT_ROLES" });
  });

  it("refuses more than one whole-school oversight duty", () => {
    for (const pair of [
      ["principal", "head_teacher"],
      ["principal", "vice_principal"],
      ["head_teacher", "assistant_head_teacher"],
      ["vice_principal", "assistant_head_teacher"],
    ]) {
      expect(validateInviteAppointmentRoleKeys(pair), pair.join("+")).toMatchObject({
        ok: false,
        code: "MULTIPLE_OVERSIGHT_APPOINTMENTS",
      });
    }
  });

  it("invite DTO schema applies the same rules at the HTTP boundary", () => {
    const base = { email: "duty@example.test", roleKey: "teacher" as const };
    for (const k of INVITE_APPOINTMENT_ROLE_KEYS) {
      const parsed = inviteAdminSchema.parse({ ...base, appointmentRoleKeys: [k] });
      expect(parsed.appointmentRoleKeys, k).toEqual([k]);
    }
    // Duplicates dedupe in the DTO too (no DTO/service inconsistency).
    expect(
      inviteAdminSchema.parse({ ...base, appointmentRoleKeys: ["exam_officer", "exam_officer"] })
        .appointmentRoleKeys,
    ).toEqual(["exam_officer"]);
    expect(() =>
      inviteAdminSchema.parse({ ...base, appointmentRoleKeys: ["principal", "vice_principal"] }),
    ).toThrow();
    expect(() =>
      inviteAdminSchema.parse({
        ...base,
        appointmentRoleKeys: ["hod_coordinator", "exam_officer", "guidance_counsellor", "vice_principal"],
      }),
    ).toThrow();
    expect(() =>
      inviteAdminSchema.parse({ ...base, appointmentRoleKeys: ["secretary" as never] }),
    ).toThrow();
  });

  it("seeded admin and owner can delegate every invite appointment; a limited actor cannot", () => {
    for (const k of INVITE_APPOINTMENT_ROLE_KEYS) {
      expect(coversAll(admin.permissions, defs.get(k)!.permissions), `admin->${k}`).toBe(true);
      expect(coversAll(owner.permissions, defs.get(k)!.permissions), `owner->${k}`).toBe(true);
    }
    const limited: PolicyActor = { id: "lim", roleKeys: ["admin"], permissions: new Set(["user.read"]) };
    for (const k of INVITE_APPOINTMENT_ROLE_KEYS) {
      expect(coversAll(limited.permissions, defs.get(k)!.permissions), `limited->${k}`).toBe(false);
    }
  });
});

describe("deputy oversight bundle (Vice Principal / Assistant Head Teacher)", () => {
  // CONFIRMED deputy scope + defaults (Voclain, 2026-12-18): leadership
  // functions included; Insights/AI spend, flagged-message oversight and
  // grading-scheme writes excluded (deputies read the scheme; changing it
  // is Exam Officer/Principal/Head, as are promotion/principal-note).
  // presence.review also excluded (2026-12-19): deputies see Smart
  // Attendance gate presence read-only (presence.read); corrections and
  // offline reviews stay owner/admin/Principal/Head, export owner/admin.
  const excluded = [
    "insight.read", "messages.oversee", "staff-attendance.manage",
    "grading-scheme.update", "grading-component.create",
    "grading-component.update", "grading-component.delete",
    "grade-boundary.update",
    "presence.review",
  ];

  it("is exactly oversight minus Insights, flagged messages, staff-attendance corrections, grading writes and presence review", () => {
    expect([...DEPUTY_OVERSIGHT_PERMISSIONS].sort()).toEqual(
      SCHOOL_OVERSIGHT_PERMISSIONS.filter((p) => !excluded.includes(p)).sort(),
    );
    for (const p of excluded) expect(DEPUTY_OVERSIGHT_PERMISSIONS).not.toContain(p);
  });

  it("keeps the leadership functions and parent-message reply/start", () => {
    for (const p of [
      "dashboard.read",
      "student.read",
      "attendance.read",
      "attendance.mark",
      "presence.read",
      "report-card.read",
      "report-card.principal-approve",
      "report-card.release",
      "behaviour.read",
      "behaviour.decide",
      "announcement.read",
      "announcement.create",
      "admission.read",
      "admission.review",
      "messages.read",
      "messages.reply",
      "messages.start",
    ]) {
      expect(DEPUTY_OVERSIGHT_PERMISSIONS, p).toContain(p);
    }
    // No fees/settings/roles/payroll/mass-email surface in the bundle:
    // announcement.create is narrowed in the service (no email/website/
    // withdraw-others), and there is no admission.manage/admit/documents.
    for (const p of [
      "insight.read",
      "messages.oversee",
      "staff-attendance.manage",
      "admission.manage",
      "admission.admit",
      "admission.settings",
      "payment.record",
      "payroll.process",
      "payroll.transfer",
      "user.invite",
      "role.update",
      "school.update",
      "health.read",
      "reports.export",
      "report-card.reopen",
      "grading-scheme.update",
      "grading-component.create",
      "grading-component.update",
      "grading-component.delete",
      "grade-boundary.update",
      "presence.review",
      "presence.export",
    ]) {
      expect(DEPUTY_OVERSIGHT_PERMISSIONS, p).not.toContain(p);
    }
    // Read-only scheme access stays, so deputies approve against it.
    expect(DEPUTY_OVERSIGHT_PERMISSIONS).toContain("grading-scheme.read");
  });

  it("seed grants deputy bundle to vice/assistant and full oversight to principal/head", () => {
    const seed = new Map(SYSTEM_ROLE_SEEDS.map((r) => [r.key, r]));
    expect([...seed.get("vice_principal")!.permissions].sort()).toEqual(
      [...DEPUTY_OVERSIGHT_PERMISSIONS].sort(),
    );
    expect([...seed.get("assistant_head_teacher")!.permissions].sort()).toEqual(
      [...DEPUTY_OVERSIGHT_PERMISSIONS].sort(),
    );
    expect([...seed.get("principal")!.permissions].sort()).toEqual(
      [...SCHOOL_OVERSIGHT_PERMISSIONS].sort(),
    );
    expect([...seed.get("head_teacher")!.permissions].sort()).toEqual(
      [...SCHOOL_OVERSIGHT_PERMISSIONS].sort(),
    );
    // No duplicate permission in any of the four bundles (migration parity).
    for (const k of ["principal", "head_teacher", "vice_principal", "assistant_head_teacher"]) {
      const perms = seed.get(k)!.permissions;
      expect(new Set(perms).size, k).toBe(perms.length);
    }
  });
});

describe("secretary is a base role", () => {
  const call = (a: PolicyActor, t: PolicyTarget, add: string[], remove: string[]) =>
    resolveRoleChange({ actor: a, target: t, add, remove, defs });

  it("a secretary-only person can receive an appointment", () => {
    const r = call(admin, target("s", ["secretary"]), ["guidance_counsellor"], []);
    expect(r.denial).toBeNull();
    expect(r.resulting.sort()).toEqual(["guidance_counsellor", "secretary"]);
  });

  it("secretary can swap to teacher without another base role in between", () => {
    const r = call(admin, target("s", ["secretary"]), ["teacher"], ["secretary"]);
    expect(r.denial).toBeNull();
    expect(r.resulting).toEqual(["teacher"]);
  });
});
