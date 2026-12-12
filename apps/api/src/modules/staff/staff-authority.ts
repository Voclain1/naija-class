import {
  APPOINTMENT_ROLE_KEYS,
  ConflictError,
  ForbiddenError,
  PERMISSION_WILDCARD,
  STAFF_ROLE_KEYS,
  ValidationError,
  type StaffCapabilityDto,
  type StaffLifecycleState,
  type StaffRoleKind,
} from "@school-kit/types";

// Staff Management 2.0 — the authority matrix (docs/modules/staff-management-v2.md §3.2).
//
// PURE: no database, no clock. Everything a request needs from the database
// (the actor's roles, the target's roles, each role's permissions) is read by
// the caller, inside the transaction that will act on it, and handed in. That
// is what lets the whole matrix be unit-tested exhaustively, and it is why
// the preview and the confirmation cannot disagree: both call these functions
// with state read under the same lock.
//
// The permission guard decides who may USE the staff tools. This file decides
// who may do THIS to THAT person.

/** Bump whenever a rule below changes. Part of every preview's proof. */
export const STAFF_POLICY_VERSION = 1;

export type ActorTier = "OWNER" | "ADMIN" | "NONE";

export interface PolicyActor {
  id: string;
  roleKeys: readonly string[];
  /** Union of the permission strings of every role the actor holds. */
  permissions: ReadonlySet<string>;
}

export interface PolicyTarget {
  id: string;
  roleKeys: readonly string[];
  lifecycle: StaffLifecycleState;
}

export interface RoleDefinition {
  key: string;
  permissions: readonly string[];
}

const KNOWN_ROLE_KEYS: ReadonlySet<string> = new Set(STAFF_ROLE_KEYS);
const APPOINTMENT_KEYS: ReadonlySet<string> = new Set(APPOINTMENT_ROLE_KEYS);

export function classifyRole(key: string): StaffRoleKind {
  if (key === "owner") return "PROTECTED";
  return APPOINTMENT_KEYS.has(key) ? "APPOINTMENT" : "BASE";
}

export function actorTier(roleKeys: readonly string[]): ActorTier {
  if (roleKeys.includes("owner")) return "OWNER";
  if (roleKeys.includes("admin")) return "ADMIN";
  return "NONE";
}

export function holds(permissions: ReadonlySet<string>, permission: string): boolean {
  return permissions.has(PERMISSION_WILDCARD) || permissions.has(permission);
}

export function unionPermissions(defs: readonly RoleDefinition[]): Set<string> {
  const out = new Set<string>();
  for (const d of defs) for (const p of d.permissions) out.add(p);
  return out;
}

/**
 * Which lifecycle a row is in. `is_active` is the enforcement signal; the other
 * columns explain it. A legacy deactivated row with no explanation (the old
 * teacher-profile delete) reads as SUSPENDED and can be reactivated.
 */
export function deriveLifecycle(row: {
  isActive: boolean;
  employmentStatus: "ACTIVE" | "ENDED";
  archivedAt: Date | null;
}): StaffLifecycleState {
  if (row.archivedAt) return "ARCHIVED";
  if (row.employmentStatus === "ENDED") return "ENDED";
  return row.isActive ? "ACTIVE" : "SUSPENDED";
}

// ---------------------------------------------------------------------------
// Who may be managed at all
// ---------------------------------------------------------------------------

export type DenialCode =
  | "NO_AUTHORITY"
  | "SELF"
  | "PROTECTED_OWNER"
  | "ADMIN_OWNER_ONLY"
  | "WRONG_STATE";

/**
 * The gate every management operation passes first: may this actor manage this
 * person's access at all? Returns the reason, or null when allowed.
 */
export function manageDenial(actor: PolicyActor, target: PolicyTarget): DenialCode | null {
  const tier = actorTier(actor.roleKeys);
  if (tier === "NONE") return "NO_AUTHORITY";
  if (actor.id === target.id) return "SELF";
  // Owners are protected from everyone, other owners included. Ownership
  // transfer is a separate governed workflow that does not exist yet.
  if (target.roleKeys.includes("owner")) return "PROTECTED_OWNER";
  if (tier === "ADMIN" && target.roleKeys.includes("admin")) return "ADMIN_OWNER_ONLY";
  return null;
}

// ---------------------------------------------------------------------------
// Role changes
// ---------------------------------------------------------------------------

export type RoleChangeDenialCode =
  | DenialCode
  | "UNKNOWN_ROLE"
  | "OWNER_ROLE_NOT_ASSIGNABLE"
  | "ROLE_NOT_DELEGABLE"
  | "NO_BASE_ROLE"
  | "NO_CHANGE"
  | "TARGET_NOT_ACTIVE_STAFF";

export interface RoleChangeDenial {
  code: RoleChangeDenialCode;
  message: string;
  roleKeys?: string[];
}

export interface RoleChangeResolution {
  denial: RoleChangeDenial | null;
  /** The role set after the change (meaningful only when there is no denial). */
  resulting: string[];
  /** What would actually be added/removed, after dropping no-ops. */
  added: string[];
  removed: string[];
}

/**
 * Evaluates `target + add - remove` against the authority rules. `defs` must
 * contain every role named in `current`, `add` and `remove` that exists.
 */
export function resolveRoleChange(args: {
  actor: PolicyActor;
  target: PolicyTarget;
  add: readonly string[];
  remove: readonly string[];
  defs: ReadonlyMap<string, RoleDefinition>;
}): RoleChangeResolution {
  const { actor, target, defs } = args;
  const current = [...new Set(target.roleKeys)];
  const empty = { resulting: current, added: [] as string[], removed: [] as string[] };
  const deny = (code: RoleChangeDenialCode, message: string, roleKeys?: string[]): RoleChangeResolution => ({
    ...empty,
    denial: { code, message, ...(roleKeys ? { roleKeys } : {}) },
  });

  const manage = manageDenial(actor, target);
  if (manage) return deny(manage, MANAGE_MESSAGES[manage]);
  if (target.lifecycle === "ENDED" || target.lifecycle === "ARCHIVED") {
    return deny("TARGET_NOT_ACTIVE_STAFF", "Roles cannot be changed for someone whose employment has ended or who is archived.");
  }

  const named = [...new Set([...args.add, ...args.remove])];
  const unknown = named.filter((k) => !KNOWN_ROLE_KEYS.has(k) || !defs.has(k));
  if (unknown.length) return deny("UNKNOWN_ROLE", "Unknown role.", unknown);

  // The owner role is neither granted nor removed here, by anyone.
  if (named.includes("owner")) {
    return deny("OWNER_ROLE_NOT_ASSIGNABLE", "The owner role cannot be granted or removed here. Ownership transfer is a separate process.", ["owner"]);
  }

  const added = [...new Set(args.add)].filter((k) => !current.includes(k));
  const removed = [...new Set(args.remove)].filter((k) => current.includes(k));
  if (added.length === 0 && removed.length === 0) return deny("NO_CHANGE", "That would not change anything.");

  // Only an owner grants or removes admin.
  if (actorTier(actor.roleKeys) === "ADMIN" && [...added, ...removed].includes("admin")) {
    return deny("ADMIN_OWNER_ONLY", "Only an owner can grant or remove the administrator role.", ["admin"]);
  }

  // Delegation ceiling: nobody can grant or strip a role carrying a permission
  // they do not hold themselves. Checked per role AND on the union, so a
  // combination cannot reach what no single role reaches.
  const touched = [...added, ...removed];
  const beyond = touched.filter((k) => !coversAll(actor.permissions, defs.get(k)!.permissions));
  if (beyond.length) {
    return deny("ROLE_NOT_DELEGABLE", "You can only change roles whose permissions you hold yourself.", beyond);
  }
  const unionDefs = touched.map((k) => defs.get(k)!);
  if (!coversAll(actor.permissions, [...unionPermissions(unionDefs)])) {
    return deny("ROLE_NOT_DELEGABLE", "That combination of roles goes beyond your own permissions.", touched);
  }

  const resulting = [...current.filter((k) => !removed.includes(k)), ...added];
  if (!resulting.some((k) => classifyRole(k) === "BASE" || k === "owner")) {
    return deny("NO_BASE_ROLE", "Everyone needs at least one main role. Appointment roles are added alongside it.");
  }
  return { denial: null, resulting, added, removed };
}

/**
 * Permissions that are a strictly NARROWER slice of another one, so holding
 * the broader permission already covers delegating the narrower. Deliberately
 * tiny and explicit: a permission is added here only after review, never by
 * pattern. `timetable.own.read` (a teacher reads their own timetable) is a
 * subset of `timetable.read` (reads all of them), which the administrator holds.
 */
export const NARROWER_THAN: Readonly<Record<string, string>> = {
  "timetable.own.read": "timetable.read",
};

function covers(held: ReadonlySet<string>, permission: string): boolean {
  if (permission === PERMISSION_WILDCARD) return false; // "*" (the owner role) is never delegable
  if (held.has(permission)) return true;
  const broader = NARROWER_THAN[permission];
  return broader !== undefined && held.has(broader);
}

export function coversAll(held: ReadonlySet<string>, needed: readonly string[]): boolean {
  if (held.has(PERMISSION_WILDCARD)) return true;
  return needed.every((p) => covers(held, p));
}

const MANAGE_MESSAGES: Record<DenialCode, string> = {
  NO_AUTHORITY: "Only an owner or administrator can manage staff access.",
  SELF: "You cannot change your own access. Ask another administrator.",
  PROTECTED_OWNER: "Owner accounts are protected and cannot be changed here.",
  ADMIN_OWNER_ONLY: "Only an owner can manage an administrator.",
  WRONG_STATE: "That is not possible in this person's current state.",
};

export function manageMessage(code: DenialCode): string {
  return MANAGE_MESSAGES[code];
}

// ---------------------------------------------------------------------------
// Lifecycle transitions
// ---------------------------------------------------------------------------

export type LifecycleOp = "SUSPEND" | "REACTIVATE";

const TRANSITIONS: Record<LifecycleOp, { from: StaffLifecycleState; to: StaffLifecycleState }> = {
  SUSPEND: { from: "ACTIVE", to: "SUSPENDED" },
  REACTIVATE: { from: "SUSPENDED", to: "ACTIVE" },
};

export function lifecycleTarget(op: LifecycleOp): StaffLifecycleState {
  return TRANSITIONS[op].to;
}

export function lifecycleDenial(actor: PolicyActor, target: PolicyTarget, op: LifecycleOp): DenialCode | null {
  const manage = manageDenial(actor, target);
  if (manage) return manage;
  return target.lifecycle === TRANSITIONS[op].from ? null : "WRONG_STATE";
}

// ---------------------------------------------------------------------------
// Capabilities (server-derived; the client never recomputes these)
// ---------------------------------------------------------------------------

export function deriveCapabilities(args: {
  actor: PolicyActor;
  target: PolicyTarget;
  defs: ReadonlyMap<string, RoleDefinition>;
  /** Defaults to true; the service passes the live switch (staff-flags.ts). */
  emailChangeEnabled?: boolean;
}): {
  updateProfile: StaffCapabilityDto;
  updateEmail: StaffCapabilityDto;
  changeRoles: StaffCapabilityDto;
  suspend: StaffCapabilityDto;
  reactivate: StaffCapabilityDto;
  revokeSessions: StaffCapabilityDto;
  viewActivity: StaffCapabilityDto;
  assignableRoleKeys: string[];
} {
  const { actor, target, defs } = args;
  const cap = (denial: string | null, extra: Partial<StaffCapabilityDto> = {}): StaffCapabilityDto =>
    denial ? { allowed: false, reasonCode: denial } : { allowed: true, ...extra };
  const need = (permission: string): string | null => (holds(actor.permissions, permission) ? null : "NO_PERMISSION");

  const manage = need("user.update") ?? manageDenial(actor, target);
  const roles = need("role.update") ?? manageDenial(actor, target);
  const ended = target.lifecycle === "ENDED" || target.lifecycle === "ARCHIVED";

  // Editing a profile is not an access change: a person may edit their own
  // record, and an owner another owner's. Everything that decides who can SIGN
  // IN as someone (email) uses the strict gate instead.
  const profileDenial = need("user.update") ?? profileEditDenial(actor, target);
  // Archived staff cannot be edited (PATCH refuses with
  // INVALID_LIFECYCLE_TRANSITION); the capability must say so too, or the
  // client shows an edit action the server then rejects.
  const updateProfile = cap(profileDenial ?? (target.lifecycle === "ARCHIVED" ? "WRONG_STATE" : null));
  const updateEmail: StaffCapabilityDto =
    args.emailChangeEnabled === false
      ? { allowed: false, reasonCode: "EMAIL_CHANGE_DISABLED" }
      : cap(manage, { requiresReason: true, requiresReauthentication: true });

  const assignable = ended || roles
    ? []
    : STAFF_ROLE_KEYS.filter((k) => k !== "owner" && !(actorTier(actor.roleKeys) === "ADMIN" && k === "admin") && defs.has(k) && coversAll(actor.permissions, defs.get(k)!.permissions));

  return {
    updateProfile,
    updateEmail,
    changeRoles: cap(roles ?? (ended ? "WRONG_STATE" : null), { requiresReason: false }),
    suspend: cap(need("user.deactivate") ?? lifecycleDenial(actor, target, "SUSPEND"), { requiresReason: true, requiresReauthentication: true }),
    reactivate: cap(need("user.deactivate") ?? lifecycleDenial(actor, target, "REACTIVATE")),
    revokeSessions: cap(manage, { requiresReason: true }),
    viewActivity: cap(need("user.read")),
    assignableRoleKeys: [...assignable],
  };
}

/** Profile edits (names, employment details): looser than access changes, never looser than owner protection. */
export function profileEditDenial(actor: PolicyActor, target: PolicyTarget): DenialCode | null {
  const tier = actorTier(actor.roleKeys);
  if (tier === "NONE") return "NO_AUTHORITY";
  if (actor.id === target.id) return null;
  if (target.roleKeys.includes("owner")) return tier === "OWNER" ? null : "PROTECTED_OWNER";
  if (tier === "ADMIN" && target.roleKeys.includes("admin")) return "ADMIN_OWNER_ONLY";
  return null;
}

export function isAppointmentRole(key: string): boolean {
  return APPOINTMENT_KEYS.has(key);
}

/** The HTTP error for a role-change denial; shared by every role writer. */
export function roleChangeDenialError(d: RoleChangeDenial): Error {
  const details = { code: d.code, ...(d.roleKeys ? { roleKeys: d.roleKeys } : {}) };
  switch (d.code) {
    case "UNKNOWN_ROLE":
    case "NO_CHANGE":
    case "NO_BASE_ROLE":
      return new ValidationError(d.code, d.message, details);
    case "TARGET_NOT_ACTIVE_STAFF":
    case "WRONG_STATE":
      return new ConflictError("INVALID_LIFECYCLE_TRANSITION", d.message, details);
    default:
      return new ForbiddenError(d.code, d.message, details);
  }
}
