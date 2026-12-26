import { describe, expect, it } from "vitest";

import { basePrisma } from "@school-kit/db";

// Phase 3 / Slice 12 — mechanical conformance gate for SECURITY DEFINER
// functions, replacing the "if this list grows past 5, refactor" human-memory
// threshold (CLAUDE.md) with a standing check that holds at any count.
//
// SECURITY_DEFINER_FUNCTIONS is the single source of truth this spec checks
// against. CLAUDE.md's "SECURITY DEFINER functions — index" table must list
// exactly these functions — if a future migration adds a new `SECURITY
// DEFINER` function without updating both places, this spec fails loudly
// (assertion below compares the DB's actual prosecdef=true set against this
// list) instead of the drift going unnoticed.
//
// Every function in the inventory must, per the discipline documented in
// 20260516000000_add_auth_lookup_functions and CLAUDE.md:
//   1. be owned by the migration role (school_kit), never a runtime role;
//   2. pin `search_path = public, pg_temp`;
//   3. have EXECUTE revoked from PUBLIC and granted to app_user only.
const SECURITY_DEFINER_FUNCTIONS = [
  "auth_check_signup_uniqueness",
  "auth_resolve_session",
  "auth_lookup_user_for_login",
  "auth_resolve_invitation_by_token_hash",
  "create_audit_log_partition",
  "encrypt_bvn",
  "decrypt_bvn",
  // Phase 4 / Slice 2 — guardian portal auth (2026-07-16).
  "auth_resolve_guardian_session",
  "auth_lookup_guardians_for_login",
  "auth_resolve_guardian_invitation_by_token_hash",
  // Phase 0 gap closed — forgot/reset password flow (2026-07-24).
  "auth_lookup_user_for_password_reset",
  "auth_resolve_password_reset_token",
  // Platform super-admin — internal, read-only, cross-tenant admin surface
  // (2026-08-02).
  "platform_admin_resolve_session",
  "platform_admin_list_schools",
  "platform_admin_list_users",
  // Platform super-admin — school provisioning, the surface's first write
  // (2026-08-07).
  "platform_admin_check_owner_email_available",
  "platform_support_resolve_session",
  // Paystack assisted setup — cross-tenant operator queue (2026-08-15).
  // See docs/modules/paystack-assisted-setup.md §3: the banking-detail read
  // deliberately does NOT get a second function (it runs under an ordinary
  // GUC once the school is known), so this initiative adds exactly one.
  "platform_admin_list_paystack_setup_requests",
  // Phase 6 / Slice 3 — student portal auth (2026-08-15). THREE functions,
  // not the two the slice plan-first anticipated: D26 replaced
  // guardian-typed passwords with a single-use invitation token, and a child
  // opening that link has no session and no school context, so resolving it
  // is a pre-tenant read like every other invitation lookup here.
  //
  // This brings the count to 20 — exactly the cadence-review trigger set at
  // the last review. That review is recorded in phase-6.md §14.13.
  "auth_resolve_student_session",
  "auth_lookup_student_for_login",
  "auth_resolve_student_invitation",
  // Guardian portal password recovery (2026-08-27) — count 20 -> 22.
  // Both are pre-tenant reads for PUBLIC endpoints, and both are
  // deliberately narrower than the login-path function they sit beside:
  // ..._for_password_reset never returns password_hash (same separation
  // auth_lookup_user_for_password_reset keeps from
  // auth_lookup_user_for_login), and ..._reset_token returns no name or
  // email because a public, attacker-supplied token must not identify whose
  // account it opens.
  //
  // Next cadence review remains due at 23.
  "auth_lookup_guardians_for_password_reset",
  "auth_resolve_guardian_password_reset_token",
  // Opening the website from the app, already signed in (2026-09-23).
  // Pre-tenant by definition: the browser arrives with a token and no school.
  "auth_resolve_web_handoff_token",
  "messaging_resolve_termii_school",
] as const;

interface SecurityDefinerRow {
  name: string;
  owner: string;
  config: string[] | null;
}

interface PrivilegeRow {
  routine_name: string;
  grantee: string;
  privilege_type: string;
}

describe("SECURITY DEFINER inventory conformance (Phase 3 / Slice 12 refactor)", () => {
  it("the DB's actual prosecdef=true set matches SECURITY_DEFINER_FUNCTIONS exactly", async () => {
    const rows = await basePrisma.$queryRaw<Array<{ name: string }>>`
      SELECT p.proname AS name
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.prosecdef = true
    `;
    const actual = rows.map((r) => r.name).sort();
    const expected = [...SECURITY_DEFINER_FUNCTIONS].sort();
    expect(actual).toEqual(expected);
  });

  it.each(SECURITY_DEFINER_FUNCTIONS)(
    "%s is owned by school_kit with search_path pinned",
    async (name) => {
      const rows = await basePrisma.$queryRaw<SecurityDefinerRow[]>`
        SELECT
          p.proname AS name,
          pg_get_userbyid(p.proowner) AS owner,
          p.proconfig AS config
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = ${name}
      `;
      expect(rows).toHaveLength(1);
      const [row] = rows;
      expect(row.owner).toBe("school_kit");
      expect(row.config ?? []).toEqual(
        expect.arrayContaining([expect.stringMatching(/^search_path=public,\s*pg_temp$/)]),
      );
    },
  );

  it.each(SECURITY_DEFINER_FUNCTIONS)(
    "%s has EXECUTE revoked from PUBLIC and granted to app_user",
    async (name) => {
      const rows = await basePrisma.$queryRaw<PrivilegeRow[]>`
        SELECT routine_name, grantee, privilege_type
        FROM information_schema.routine_privileges
        WHERE routine_schema = 'public' AND routine_name = ${name}
      `;
      const grantees = rows.map((r) => r.grantee);
      expect(grantees).not.toContain("PUBLIC");
      expect(
        rows.some((r) => r.grantee === "app_user" && r.privilege_type === "EXECUTE"),
      ).toBe(true);
    },
  );

  // Supplementary check specific to the BVN encryption design (CLAUDE.md
  // "encrypt_bvn"/"decrypt_bvn" rows): the raw pgcrypto primitives themselves
  // must not be directly callable by app_user — only the two wrapper
  // functions above may invoke them (they run with school_kit's privileges
  // as SECURITY DEFINER). Without this, app_user could bypass the wrappers
  // entirely and call pgp_sym_decrypt with a guessed key directly.
  it.each(["pgp_sym_encrypt", "pgp_sym_decrypt"])(
    "%s (raw pgcrypto primitive) has EXECUTE revoked from PUBLIC and NOT granted to app_user",
    async (name) => {
      const rows = await basePrisma.$queryRaw<PrivilegeRow[]>`
        SELECT routine_name, grantee, privilege_type
        FROM information_schema.routine_privileges
        WHERE routine_name = ${name}
      `;
      const grantees = rows.map((r) => r.grantee);
      expect(grantees).not.toContain("PUBLIC");
      expect(grantees).not.toContain("app_user");
    },
  );
});
