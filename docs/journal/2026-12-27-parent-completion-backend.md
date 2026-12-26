# 2026-12-27 — Parent completion (backend)

Base: main `de77ad2`. Branch: `feat/parent-completion-backend`. Draft PR
only — no merge, no deploy, no student import run.

Built: name+class+gender student import (fullName column, DOB optional with
`date_of_birth_unknown`, auto admission via existing numbering policy,
missing guardian graceful), per-student parent claim links (hashed token,
school-id prefix so no new SECURITY DEFINER), portal proposals, owner/admin
approval queue (audited, class admin-only and not proposable), per-class
completeness API. Migration `20270407120000_parent_completion` with FORCE
RLS on both new tables.

Contract for the frontend workstream: `docs/modules/parent-completion.md`
revision 1. `StudentDto`/`PortalStudentDto` DOB is nullable now.

Pending: CI on the PR head; frontend screens + onboarding-guide copy;
maintainer preview and explicit approval before any merge (merge deploys
and runs the migration).

Update (same PR): urgent invitation-accept fix + teacher/parent context
safeguard. Existing account accepting an invite (e.g. platform admin as
teacher at another school) previously hit the global `users.email` unique
index — the collision check ran inside `withTenant(invitedSchool)` where
RLS hides other schools' users — and got an unexpected error. Now email/
phone uniqueness is per-school (migration
`20270407130000_user_membership_per_school`), accept verifies the existing
password before claiming (wrong password = clear
`EXISTING_ACCOUNT_PASSWORD_MISMATCH`, invite unconsumed), attaches a
separate membership (platform flag never copied), login with several
matching memberships requires explicit school selection, `/auth/me`
exposes staff context + memberships for banner/switcher, parent DTOs
carry `context: "PARENT"`, audit metadata records context. Teacher+parent
same-person isolation tested (own children only in portal, teacher
role-bound in staff, no identity merge).
