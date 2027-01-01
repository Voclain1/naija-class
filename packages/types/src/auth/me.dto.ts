import type { SchoolMeDto } from "../onboarding/school.dto.js";
import type { PlanStatusDto } from "../plans/index.js";
import type { SignupOwnerUserDto } from "./signup-owner.dto.js";
import type { SupportAccessMeDto } from "../platform-admin/platform-support-access.dto.js";
import type { StaffMembershipChoiceDto } from "./login.dto.js";

// One role grant as exposed by GET /auth/me. `permissions` may be the
// wildcard `["*"]` for the owner role, or a string[] of permission keys
// (see packages/types/src/permissions.ts).
export interface AuthMeRoleDto {
  key: string;
  name: string;
  permissions: string[];
}

// Response of GET /auth/me. `permissions` is the flattened, deduped union
// across all role grants. If any role has `*`, the array is exactly
// `["*"]` — clients should treat it as "all permissions" and short-circuit
// their own permission checks rather than enumerate.
//
// `school` is the wider SchoolMeDto (not the narrower SignupOwnerSchoolDto)
// because the onboarding wizard needs the full set of editable fields to
// pre-fill its forms without an extra round-trip on every page mount.
export interface MeResponse {
  user: SignupOwnerUserDto;
  school: SchoolMeDto;
  roles: AuthMeRoleDto[];
  permissions: string[];
  // Present only inside a platform support session (setup-only).
  supportAccess?: SupportAccessMeDto | null;
  /** Explicit active context for the staff banner/switcher. */
  context?: { kind: "STAFF"; schoolId: string; schoolName: string };
  /** Every staff membership for this email; the Branches switcher switches with that school's password. */
  memberships?: Array<StaffMembershipChoiceDto & { isCurrent: boolean }>;
  /**
   * Branches entitlement for THIS school (2026-12-30): paid plans and
   * pioneer-active schools are entitled automatically; a free-plan school
   * that is neither is entitled only via the operator-set `branches`
   * feature switch, reported as source "manual". The switcher box is
   * hidden when not entitled; the API refuses add/switch too.
   */
  branches?: BranchesEntitlementDto;
  /** Phase B: plan/Pioneer status, always visible to owner/admin in staff app. */
  planStatus?: PlanStatusDto;
}

export interface BranchesEntitlementDto {
  entitled: boolean;
  plan: string;
  source: "paid" | "pioneer" | "manual" | "none";
}
