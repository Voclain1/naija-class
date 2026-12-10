DO $$
BEGIN
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'users'::regclass
      AND convalidated AND contype = 'c'
      AND conname IN ('users_employment_end_requires_ended',
                     'users_suspension_reason_requires_suspended',
                     'users_access_version_nonnegative')) <> 3 THEN
    RAISE EXCEPTION 'Staff lifecycle constraints missing or unvalidated';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_index WHERE indexrelid = 'users_school_id_archived_at_idx'::regclass
      AND indrelid = 'users'::regclass AND indisvalid) THEN
    RAISE EXCEPTION 'Archived staff index missing or invalid';
  END IF;
  IF enum_range(NULL::"EmploymentStatus")::text <> '{ACTIVE,ENDED}'
      OR enum_range(NULL::"EmploymentType")::text <> '{FULL_TIME,PART_TIME,CONTRACT,VOLUNTEER}' THEN
    RAISE EXCEPTION 'Employment enum shape changed';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('auth_resolve_session', 'auth_lookup_user_for_login')
      AND prosecdef AND proconfig @> ARRAY['search_path=public, pg_temp']
      AND has_function_privilege('app_user', oid, 'EXECUTE')) <> 2 THEN
    RAISE EXCEPTION 'Auth resolver privilege or search path changed';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
      AND proname IN ('auth_resolve_session', 'auth_lookup_user_for_login')) <> 2 THEN
    RAISE EXCEPTION 'Unexpected authentication function overload';
  END IF;
  IF pg_get_function_result('auth_resolve_session(text)'::regprocedure) <>
      'TABLE(session_id text, user_id text, school_id text, expires_at timestamp without time zone, user_is_active boolean, school_suspended boolean, session_revoked_at timestamp without time zone)' THEN
    RAISE EXCEPTION 'Unexpected session resolver result';
  END IF;
END
$$;
