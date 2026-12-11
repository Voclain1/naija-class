-- Minimal fixture for the real controller, whose application is a stand-in.
CREATE FUNCTION qualification_old_resolver() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
DROP FUNCTION qualification_old_resolver();
CREATE TABLE users (id text PRIMARY KEY, is_active boolean NOT NULL);
CREATE TABLE sessions (
    user_id text NOT NULL REFERENCES users(id),
    token_hash text NOT NULL,
    revoked_at timestamptz
);
INSERT INTO users VALUES ('qualification-staff', true);
INSERT INTO sessions VALUES (
    'qualification-staff',
    encode(sha256(convert_to('qual-revoked-staff-session', 'UTF8')), 'hex'),
    now()
);
