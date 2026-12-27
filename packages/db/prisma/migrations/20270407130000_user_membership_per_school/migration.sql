-- One person, separate memberships per school (2026-12-27).
--
-- Bug: an existing user (e.g. a platform admin whose account lives at
-- another school) accepting a teacher invitation hit a global unique
-- violation on users.email and got an unexpected error. The accept flow
-- checked for an existing user inside withTenant(invitedSchool), where
-- FORCE RLS hides users from other schools, then the INSERT collided
-- with the GLOBAL unique index.
--
-- Model: a User row is a membership of ONE school. The same person may
-- hold one membership per school, each with its own roles, session and
-- context — staff access never bleeds across schools, and a parent
-- (Guardian) identity is never merged with a staff membership.
-- Uniqueness therefore moves from global to per-school. Login already
-- looks candidates up through auth_lookup_user_for_login (which returns
-- every matching row); the API now requires an explicit school choice
-- when several memberships match the password.
--
-- Existing data cannot violate the new indexes: global uniqueness is
-- strictly stronger than per-school uniqueness.

DROP INDEX IF EXISTS "users_email_key";
DROP INDEX IF EXISTS "users_phone_key";

CREATE UNIQUE INDEX "users_school_id_email_key" ON "users"("school_id", "email");
CREATE UNIQUE INDEX "users_school_id_phone_key" ON "users"("school_id", "phone");
