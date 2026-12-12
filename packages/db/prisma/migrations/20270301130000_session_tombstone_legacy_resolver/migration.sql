-- Preserve the resolver signature and distinguish a tombstone on current code.
-- Legacy guards that ignore revoked_at must still reject a revoked row on a
-- database lookup. Old cache entries and old code that issues sessions remain
-- outside this guarantee. Follow the fenced cutover procedure.
CREATE OR REPLACE FUNCTION auth_resolve_session(p_token_hash text)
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
    CASE WHEN s.revoked_at IS NOT NULL
      THEN LEAST(s.expires_at, s.revoked_at, CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ELSE s.expires_at
    END                           AS expires_at,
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
