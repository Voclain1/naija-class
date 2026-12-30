import { z } from "zod";

import type { SignupOwnerSchoolDto, SignupOwnerUserDto } from "./signup-owner.dto.js";

// Login intentionally validates leniently. The signup schema enforces
// password complexity; login MUST NOT — otherwise an attacker could probe
// "is this account's password compliant with current policy?" by watching
// 400 vs 401 responses. Whatever the caller sends, if it doesn't match
// what is stored, the response is the same generic INVALID_CREDENTIALS.
export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1, "password is required").max(128),
  // The school's own address the person signed in at
  // (docs/modules/school-hosted-apps.md). When given, only an account at that
  // school is considered; absent (portal.schoolkit.ng, the apps), any school.
  schoolCode: z.string().trim().toLowerCase().min(1).max(63).optional(),
});

export type LoginInput = z.infer<typeof loginSchema>;

// Discriminated union: when the user has 2FA enabled, login issues a
// short-lived challenge token instead of a session. The client must POST
// that token + a TOTP code to /auth/2fa/challenge to complete the flow.
// Both branches share the same HTTP 200 status; the client branches on
// `requiresTwoFactor`.
//
// A third branch (2026-10-19): the password was right but was set under the
// older Phase 0 rules. No session is issued; `resetToken` is a single-use,
// 15-minute password-reset token for POST /auth/reset-password, so the person
// chooses a password under today's rules and then signs in with it.
export interface StaffMembershipChoiceDto {
  schoolId: string;
  schoolName: string;
  /** Resubmit login with this as schoolCode to enter that membership. */
  schoolCode: string;
}

export type LoginResponse =
  | {
      requiresTwoFactor: false;
      requiresSchoolSelection?: false;
      passwordUpdateRequired?: false;
      user: SignupOwnerUserDto;
      school: SignupOwnerSchoolDto;
      token: string;
    }
  | { requiresTwoFactor: false; passwordUpdateRequired: true; resetToken: string }
  | { requiresTwoFactor: true; challengeToken: string }
  // One person, several school memberships, same password matched more
  // than one: no session is minted until they explicitly choose a school
  // (resubmit with schoolCode). Contexts never merge or bleed.
  | {
      requiresTwoFactor: false;
      requiresSchoolSelection: true;
      passwordUpdateRequired?: false;
      memberships: StaffMembershipChoiceDto[];
    };

// Switching between schools one person administers (branches/annexes are
// separate schools/tenants on SchoolKit — never sections of one tenant).
// The caller is already signed in at school A; entering school B still
// requires school B's own password (and its 2FA, when enabled). Sharing an
// email across memberships never by itself grants entry to another school:
// a membership created with someone else's email must not become a key to
// their real school.
export const switchSchoolSchema = z.object({
  schoolCode: z.string().trim().toLowerCase().min(1).max(63),
  password: z.string().min(1).max(128),
});

export type SwitchSchoolInput = z.infer<typeof switchSchoolSchema>;

// Same branches as login minus school selection: the target is
// explicit, so that branch can never come back from a switch. Spelled
// out rather than Exclude<LoginResponse, ...>: the other branches do
// not all carry requiresSchoolSelection, so Exclude keeps the
// selection branch and the type lies.
export type SwitchSchoolResponse =
  | {
      requiresTwoFactor: false;
      requiresSchoolSelection?: false;
      passwordUpdateRequired?: false;
      user: SignupOwnerUserDto;
      school: SignupOwnerSchoolDto;
      token: string;
    }
  | { requiresTwoFactor: false; passwordUpdateRequired: true; resetToken: string }
  | { requiresTwoFactor: true; challengeToken: string };

// Add another school (branch) under the same administrator. Public signup
// refuses an email that already exists, so a second school for the same
// proprietor is created signed-in instead: prove the current school's
// password, name the new school, choose its password (may match).
export const addSchoolSchema = z.object({
  schoolName: z.string().trim().min(2, "Enter the school name.").max(120),
  currentPassword: z.string().min(1).max(128),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters.")
    .max(128)
    .regex(/[A-Z]/, "Password needs an uppercase letter (A-Z).")
    .regex(/[a-z]/, "Password needs a lowercase letter (a-z).")
    .regex(/[0-9]/, "Password needs a number (0-9).")
    .regex(/[^A-Za-z0-9]/, "Password needs a symbol, e.g. !"),
});

export type AddSchoolInput = z.infer<typeof addSchoolSchema>;
