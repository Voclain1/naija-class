import { z } from "zod";
import { RESERVED_SLUGS } from "./reserved-slugs.js";

// Slug rules: lowercase letters, digits, hyphens. 3–40 chars. Cannot start or
// end with a hyphen. Becomes a subdomain (<slug>.schoolkit.ng).
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

// Phone: tolerant E.164-ish. Permits a leading + and 10–15 digits.
// Real validation (country code, MNO prefix for Nigeria) lives in Phase 3.
const PHONE_RE = /^\+?[0-9]{10,15}$/;

export const signupOwnerSchema = z.object({
  schoolName: z.string().trim().min(2, "Enter your school name (at least 2 characters).").max(120, "School name is too long."),
  // OPTIONAL since 2026-08-12. The signup form no longer asks for it at all
  // — "slug" was the field owners most often got stuck on, and it's an
  // implementation detail they have no way to reason about at that moment.
  // When omitted, AuthService.signupOwner derives one from schoolName via
  // generateUniqueSchoolSlug() (the same generator platform-admin school
  // provisioning already used), so a school named "Bright Star Academy"
  // silently gets `bright-star-academy`.
  //
  // Kept as an accepted input rather than deleted outright: the API is a
  // public surface with existing scripted callers (smoke-test.sh, the
  // integration suites, anyone provisioning programmatically) that pick a
  // deterministic slug on purpose. Supplying one still validates and still
  // wins over the derived value.
  schoolSlug: z
    .string()
    .trim()
    // Strict: no .toLowerCase() normalization. Uppercase input fails the
    // regex below rather than being silently lowered, so a caller that
    // explicitly supplies a slug sees a clear validation error rather than
    // silently getting a different subdomain than the one it asked for.
    .regex(SLUG_RE, "lowercase letters, digits, hyphens; 3–40 chars; cannot start or end with a hyphen")
    .refine((s: string) => !RESERVED_SLUGS.has(s), { message: "slug is reserved" })
    .optional(),
  ownerFirstName: z.string().trim().min(1, "Enter your first name.").max(60, "First name is too long."),
  ownerLastName: z.string().trim().min(1, "Enter your last name.").max(60, "Last name is too long."),
  ownerEmail: z.string().trim().toLowerCase().email("Enter a valid email address — it will be your sign-in email."),
  ownerPhone: z.string().trim().regex(PHONE_RE, "Enter a valid phone number, e.g. 08012345678 or +2348012345678."),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters.")
    .max(128, "Password must be at most 128 characters.")
    .regex(/[A-Z]/, "Password needs an uppercase letter (A–Z).")
    .regex(/[a-z]/, "Password needs a lowercase letter (a–z).")
    .regex(/[0-9]/, "Password needs a number (0–9).")
    .regex(/[^A-Za-z0-9]/, "Password needs a symbol, e.g. !"),
  ndprConsent: z.literal(true, {
    errorMap: () => ({ message: "Please tick the box to agree before creating your school." }),
  }),
});

export type SignupOwnerInput = z.infer<typeof signupOwnerSchema>;

// Public-facing user DTO. Mirrors the User row but with the password hash
// stripped and dates serialized as ISO strings (Nest's default JSON
// serializer handles Date → string automatically).
export interface SignupOwnerUserDto {
  id: string;
  schoolId: string;
  email: string | null;
  phone: string | null;
  firstName: string;
  lastName: string;
  isActive: boolean;
  emailVerified: boolean;
  phoneVerified: boolean;
  // Null until the owner/admin finishes or skips the first-login product
  // tour; either action stamps it, so this is also "has seen the tour",
  // not literally "completed every step."
  tourCompletedAt: string | Date | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface SignupOwnerSchoolDto {
  id: string;
  name: string;
  slug: string;
  status: string;
  onboardingStep: number;
  ndprConsent: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
}

// What happened to the welcome email sent as soon as the school registered
// (apps/api/src/modules/auth/welcome-email.ts). ACCEPTED: the provider took
// it — not a promise it reached the inbox. REJECTED: it refused. UNKNOWN:
// delivery is uncertain and is never auto-retried. NOT_CONFIGURED: no mail
// provider configured on this server. The sign-up succeeds either way; this
// field exists so no surface claims "we emailed you" on a guess.
export type WelcomeEmailDelivery =
  | "ACCEPTED"
  | "REJECTED"
  | "UNKNOWN"
  | "NOT_CONFIGURED";

export interface SignupOwnerResponse {
  user: SignupOwnerUserDto;
  school: SignupOwnerSchoolDto;
  token: string;
  welcomeEmailDelivery: WelcomeEmailDelivery;
}
