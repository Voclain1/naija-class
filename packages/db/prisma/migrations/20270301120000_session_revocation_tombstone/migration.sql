-- Staff Management 2.0, Stage A hardening (takeover session, 2026-12-10).
--
-- 1. sessions.revoked_at — a suspension tombstones the person's session
--    rows instead of deleting them, so AuthGuard can still answer
--    USER_INACTIVE ("your account is no longer active") instead of
--    INVALID_SESSION ("sign in again") to someone the server will refuse
--    at login. A tombstoned row never authenticates again, including
--    after reactivation; the session sweeper removes it after expiry.
--    Nullable and additive: the previous release ignores the column, and
--    its delete-based revocation keeps working against this schema.
--
-- 2. auth_resolve_session gains session_revoked_at (return-shape change,
--    so DROP + CREATE, as in 20261007120000). Same function, same owner,
--    same pinned search_path, EXECUTE revoked from PUBLIC and granted to
--    app_user only: the SECURITY DEFINER inventory does not grow.
--
-- 3. auth_lookup_user_for_login gains access_version, the credential
--    epoch captured when the password is proved. Suspension, sign-out-
--    everywhere, email change and password reset bump it, and session
--    creation refuses a stale epoch, so a login in flight during a
--    revocation cannot mint a session that survives it. The column was
--    added by 20270220120000_staff_management_stage_a, which this
--    migration sorts after.
--
-- Ordering: sorts after 20270220120000 (staff Stage A) and after the
-- academic workstreams' migrations known at writing time; staff backend
-- is last in the protocol's suggested merge order (#599, #597, #598,
-- staff backend, staff frontend).

ALTER TABLE "sessions" ADD COLUMN "revoked_at" TIMESTAMP(3);

DROP FUNCTION auth_resolve_session(text);

CREATE FUNCTION auth_resolve_session(p_token_hash text)
RETURNS TABLE(
  session_id         text,
  user_id            text,
  school_id          text,
  expires_at         timestamp(3),
  user_is_active     boolean,
  school_suspended   boolean,
  session_revoked_at timestamp(3)
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    s.id                          AS session_id,
    s.user_id                     AS user_id,
    u.school_id                   AS school_id,
    s.expires_at                  AS expires_at,
    u.is_active                   AS user_is_active,
    (sc.suspended_at IS NOT NULL) AS school_suspended,
    s.revoked_at                  AS session_revoked_at
  FROM sessions s
  JOIN users u    ON u.id = s.user_id
  JOIN schools sc ON sc.id = u.school_id
  WHERE s.token_hash = p_token_hash
$$;

REVOKE ALL ON FUNCTION auth_resolve_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_resolve_session(text) TO app_user;

DROP FUNCTION auth_lookup_user_for_login(text);

CREATE FUNCTION auth_lookup_user_for_login(p_email text)
RETURNS TABLE(
  user_id        text,
  school_id      text,
  password_hash  text,
  is_active      boolean,
  access_version integer
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    u.id             AS user_id,
    u.school_id      AS school_id,
    u.password_hash  AS password_hash,
    u.is_active      AS is_active,
    u.access_version AS access_version
  FROM users u
  WHERE u.email = p_email
    AND u.password_hash IS NOT NULL
$$;

REVOKE ALL ON FUNCTION auth_lookup_user_for_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_user_for_login(text) TO app_user;
