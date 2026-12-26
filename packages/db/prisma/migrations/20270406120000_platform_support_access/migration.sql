-- Platform support access (2026-12-26, docs/modules/platform-support-access.md).
-- Additive: one new table + one SECURITY DEFINER resolver.
-- Why SECURITY DEFINER: platform_support_sessions is FORCE RLS by school_id,
-- but AuthGuard must resolve a support token before it knows the tenant --
-- the same chicken-and-egg as auth_resolve_session. Returns only ids,
-- scope, reason, expiry/revocation and the two authority booleans
-- (is_platform_admin re-read per request, user_is_active, school_suspended).
-- Deliberately NOT returned: token_hash, email/phone/names, school config.
CREATE TABLE "platform_support_sessions" (
  "id" TEXT NOT NULL,
  "school_id" TEXT NOT NULL,
  "platform_admin_user_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "scope" TEXT NOT NULL DEFAULT 'SETUP',
  "reason" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "revoked_at" TIMESTAMP(3),
  "revoke_reason" TEXT,
  "ip_address" TEXT,
  "user_agent" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "platform_support_sessions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "platform_support_sessions_scope_check" CHECK ("scope" = 'SETUP'),
  CONSTRAINT "platform_support_sessions_reason_check" CHECK (char_length("reason") BETWEEN 10 AND 500)
);
CREATE UNIQUE INDEX "platform_support_sessions_token_hash_key" ON "platform_support_sessions"("token_hash");
CREATE INDEX "platform_support_sessions_school_id_revoked_at_expires_at_idx" ON "platform_support_sessions"("school_id", "revoked_at", "expires_at");
CREATE INDEX "platform_support_sessions_platform_admin_user_id_revoked_at_idx" ON "platform_support_sessions"("platform_admin_user_id", "revoked_at");
ALTER TABLE "platform_support_sessions" ADD CONSTRAINT "platform_support_sessions_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "platform_support_sessions" ADD CONSTRAINT "platform_support_sessions_platform_admin_user_id_fkey" FOREIGN KEY ("platform_admin_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "platform_support_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "platform_support_sessions" FORCE ROW LEVEL SECURITY;
CREATE POLICY "platform_support_sessions_tenant_isolation" ON "platform_support_sessions"
  USING ("school_id" = current_setting('app.current_school_id', true))
  WITH CHECK ("school_id" = current_setting('app.current_school_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON "platform_support_sessions" TO app_user;

CREATE OR REPLACE FUNCTION platform_support_resolve_session(p_token_hash text)
RETURNS TABLE (
  support_session_id text, school_id text, platform_admin_user_id text,
  scope text, reason text, expires_at timestamp(3), revoked_at timestamp(3),
  is_platform_admin boolean, user_is_active boolean, school_suspended boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.school_id, s.platform_admin_user_id, s.scope, s.reason,
         s.expires_at, s.revoked_at, u.is_platform_admin, u.is_active,
         (sc.suspended_at IS NOT NULL)
  FROM platform_support_sessions s
  JOIN users u ON u.id = s.platform_admin_user_id
  JOIN schools sc ON sc.id = s.school_id
  WHERE s.token_hash = p_token_hash
$$;
REVOKE ALL ON FUNCTION platform_support_resolve_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_support_resolve_session(text) TO app_user;
